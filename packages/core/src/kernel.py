"""Persistent Python kernel process for forge_code, driven by one JSON message per line."""

import ast
import base64
import contextlib
import ctypes
import io
import json
import linecache
import os
import platform
import pydoc
import re
import signal
import sys
import threading
import traceback
import types

# running: a signal may interrupt the code. held: the main thread takes a lock or writes a message,
# so an interrupt waits in pending: raised there, it would leave the lock taken or the line cut.
STATE = {'running': False, 'held': False, 'pending': False}
# The threads in which a stop of the current run has raised KeyboardInterrupt.
STOPPED = set()
SEND_LOCK = threading.Lock()
CALL_LOCK = threading.Lock()
_CALL_SEQ = 0
NAMESPACE = {}
_STDOUT = None
_STDERR = None
_CELL = 0
_CELL_FILE = re.compile(r'^<cell (\d+)>$')


def _on_signal(number, frame):
    """The host stops code with SIGUSR1. SIGINT is an ordinary Ctrl+C, which code may catch and go on."""
    if number == signal.SIGUSR1:
        STOPPED.add(threading.get_ident())
    if not STATE['running']:
        return
    STATE['pending'] = STATE['held']
    if not STATE['held']:
        raise KeyboardInterrupt


def _hold_interrupts():
    if threading.current_thread() is threading.main_thread():
        STATE['held'] = True


def _release_interrupts():
    """End _hold_interrupts() and raise the interrupt that has arrived since."""
    if threading.current_thread() is threading.main_thread():
        STATE['held'] = False
        if STATE['pending']:
            STATE['pending'] = False
            raise KeyboardInterrupt


def _send(message):
    line = json.dumps(message, allow_nan=False) + '\n'
    _hold_interrupts()
    try:
        with SEND_LOCK:
            TX.write(line)
            TX.flush()
    finally:
        _release_interrupts()


def _write_marker(message, place):
    with contextlib.suppress(OSError):
        os.write(1, f"\x1e{message['marker']} {place} {message['id']}\n".encode())


def _flush():
    """Write out what Python and C libraries still buffer, so that it belongs to this run."""
    for stream in (sys.stdout, sys.stderr):
        with contextlib.suppress(Exception):
            stream.flush()
    with contextlib.suppress(Exception):
        ctypes.CDLL(None).fflush(None)


def _place(filename, line):
    """Where a line of the code is: `line 7`, or `cell 2 line 7` in code of an earlier run. None for other files."""
    match = _CELL_FILE.match(filename)
    if match is None:
        return None
    return f'line {line}' if int(match[1]) == _CELL else f'cell {match[1]} line {line}'


def _describe_error(error):
    """One exception: the lines of the code it passed through, then its type and message."""
    lines = []
    for frame, number in traceback.walk_tb(error.__traceback__):
        filename = frame.f_code.co_filename
        place = _place(filename, number)
        if place is not None:
            lines.append(f'  {place}: {linecache.getline(filename, number).strip()}')
    if lines:
        lines = [f'Traceback (cell {_CELL}):', *lines[-6:]]
    lines.append(''.join(traceback.format_exception_only(type(error), error)).rstrip('\n'))
    return '\n'.join(lines)


def _format_error(error):
    """An uncaught exception and the ones that led to it, in the order and words of the Python interpreter."""
    text = _describe_error(error)
    seen = {id(error)}
    while True:
        if error.__cause__ is not None:
            error = error.__cause__
            link = 'The above exception was the direct cause of the following exception:'
        elif error.__context__ is not None and not error.__suppress_context__:
            error = error.__context__
            link = 'During handling of the above exception, another exception occurred:'
        else:
            return text
        if id(error) in seen:
            return text
        seen.add(id(error))
        text = f'{_describe_error(error)}\n\n{link}\n\n{text}'


def _thread_error(args):
    """Print an uncaught error of a thread as usual, except one that a stop causes."""
    if not STOPPED:
        threading.__excepthook__(args)


def _check_stop():
    """Raise the stop again when the code has caught it.

    During a cleanup it is still on its way out: as KeyboardInterrupt, or as GeneratorExit in a generator
    that is being closed. Neither is an Exception.
    """
    if threading.get_ident() not in STOPPED:
        return
    error = sys.exc_info()[1]
    while error is not None:
        if not isinstance(error, Exception):
            return
        error = error.__context__
    raise KeyboardInterrupt


class _StopChecks(ast.NodeTransformer):
    """Puts a check behind every try and with statement: code that catches a stop does not run on."""

    def visit_Try(self, node):
        self.generic_visit(node)
        check = ast.Expr(ast.Call(ast.Name('__forge_check_stop__', ast.Load()), [], []))
        checked = ast.Try(body=[node], handlers=[], orelse=[], finalbody=[check])
        return ast.fix_missing_locations(ast.copy_location(checked, node))

    visit_TryStar = visit_With = visit_Try


def _execute(source):
    filename = f'<cell {_CELL}>'
    linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)
    tree = _StopChecks().visit(ast.parse(source, filename))
    exec(compile(tree, filename, 'exec', dont_inherit=True), NAMESPACE)


def _end_calls():
    """Wait for the call another thread still makes; a stop ends that call. Afterwards no signal interrupts."""
    _hold_interrupts()
    with CALL_LOCK:
        STATE['running'] = False
    STATE['held'] = STATE['pending'] = False


def _run_cell(message):
    global _CELL
    _CELL += 1
    STOPPED.clear()
    signal.signal(signal.SIGINT, _on_signal)
    signal.signal(signal.SIGUSR1, _on_signal)
    sys.stdout = _STDOUT
    sys.stderr = _STDERR
    _write_marker(message, 'begin')
    error = None
    try:
        try:
            STATE['running'] = True
            _send({'op': 'started', 'id': message['id']})
            _execute(message['code'])
        except BaseException as exc:
            # What the code raises after a stop, the KeyboardInterrupt included, is not reported.
            if not STOPPED:
                error = exc
        _end_calls()
    except KeyboardInterrupt:
        _end_calls()
    text = None if error is None else _format_error(error)
    _flush()
    _write_marker(message, 'end')
    _send({'op': 'done', 'id': message['id'], 'error': text})


IMAGE_CONTENT_TYPES = ('image/png', 'image/jpeg', 'image/webp', 'image/gif')


class Image:
    """An image returned by a tool or created in code."""

    def __init__(self, content_type, data, name='image', meta=None):
        self.content_type = content_type
        self.data = bytes(data)
        self.name = name
        self.meta = {} if meta is None else dict(meta)
        self.shown = False

    def __repr__(self):
        state = 'shown' if self.shown else 'not shown'
        return f'Image({self.content_type}, {len(self.data)} bytes, {state})'


def _is_image_object(value):
    return (
        isinstance(value, dict)
        and value.get('type') == 'image'
        and isinstance(value.get('content_type'), str)
        and isinstance(value.get('data'), str)
    )


def _images_from_value(value, prefix, path=''):
    if isinstance(value, dict):
        if _is_image_object(value):
            name = f'{prefix} {path}' if prefix and path else (path or prefix)
            meta = {}
            for key, item in value.items():
                if key in ('type', 'content_type', 'data'):
                    continue
                child = f'{path}.{key}' if path else key
                meta[key] = _images_from_value(item, prefix, child)
            data = base64.b64decode(value['data'])
            return Image(value['content_type'], data, name=name, meta=meta)
        result = {}
        for key, item in value.items():
            child = f'{path}.{key}' if path else key
            result[key] = _images_from_value(item, prefix, child)
        return result
    if isinstance(value, list):
        return [
            _images_from_value(item, prefix, f'{path}[{index}]')
            for index, item in enumerate(value)
        ]
    if isinstance(value, tuple):
        return tuple(
            _images_from_value(item, prefix, f'{path}[{index}]')
            for index, item in enumerate(value)
        )
    return value


def _image_content_type(data):
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image/png'
    if data.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg'
    if data.startswith(b'GIF87a') or data.startswith(b'GIF89a'):
        return 'image/gif'
    if len(data) >= 12 and data.startswith(b'RIFF') and data[8:12] == b'WEBP':
        return 'image/webp'
    raise ValueError('not a PNG, JPEG, WebP or GIF image')


def _send_image(image, caption):
    if image.content_type not in IMAGE_CONTENT_TYPES:
        raise ValueError(f'unsupported image content type: {image.content_type}')
    _send({
        'op': 'image',
        'name': image.name if caption is None else str(caption),
        'content_type': image.content_type,
        'data': base64.b64encode(image.data).decode('ascii'),
    })
    image.shown = True


def _send_images(value, caption):
    """Send every image in a value, in order, and return how many there were."""
    if isinstance(value, Image):
        _send_image(value, caption)
        return 1 + _send_images(value.meta, caption)
    if isinstance(value, dict):
        value = value.values()
    elif not isinstance(value, (list, tuple)):
        return 0
    return sum(_send_images(item, caption) for item in value)


def _show_bytes(data, name, caption):
    content_type = _image_content_type(data)
    _send_image(Image(content_type, data, name=name), caption)


def _float_to_uint8(array, numpy):
    finite = numpy.isfinite(array)
    pixel_values = numpy.zeros(array.shape, dtype=numpy.float64)
    finite_values = array[finite]
    if finite_values.size > 0:
        low = finite_values.min()
        high = finite_values.max()
        if low >= 0 and high <= 1:
            scaled = finite_values * 255.0
        elif high == low:
            scaled = numpy.zeros(finite_values.shape, dtype=numpy.float64)
        else:
            scaled = (finite_values - low) * (255.0 / (high - low))
        pixel_values[finite] = scaled
    pixel_values = numpy.clip(numpy.rint(pixel_values), 0, 255)
    return pixel_values.astype(numpy.uint8)


def _show(x, caption):
    if isinstance(x, (Image, dict, list, tuple)):
        if _send_images(x, caption) == 0:
            raise ValueError('no image in this value')
        return
    if isinstance(x, (str, os.PathLike)):
        path = os.fsdecode(os.fspath(x))
        with open(path, 'rb') as file:
            data = file.read()
        _show_bytes(data, os.path.basename(path), caption)
        return
    if isinstance(x, (bytes, bytearray, memoryview)):
        _show_bytes(bytes(x), 'image', caption)
        return
    buffer = io.BytesIO()
    if callable(getattr(x, 'savefig', None)):
        x.savefig(buffer, format='png')
    elif callable(getattr(x, 'save', None)) and hasattr(x, 'size'):
        x.save(buffer, format='PNG')
    elif hasattr(x, '__array_interface__'):
        try:
            import numpy
            from PIL import Image as PILImage
        except ImportError:
            raise TypeError('an array needs numpy and Pillow, install them with pip')
        array = numpy.asarray(x)
        if array.dtype.kind == 'b':
            array = numpy.where(array, 255, 0).astype(numpy.uint8)
        elif array.dtype.kind == 'f':
            array = _float_to_uint8(array, numpy)
        PILImage.fromarray(array).save(buffer, format='PNG')
    else:
        raise TypeError(
            f'{type(x).__name__} is not an image: pass an Image, a tool result, an image file, '
            'image bytes, an array, a PIL image or a matplotlib figure'
        )
    _show_bytes(buffer.getvalue(), 'image', caption)


def _show_label(caption):
    """What names a failed show(): its caption, else the line of the code that called it."""
    if caption is not None:
        return f' [{caption}]'
    frame = sys._getframe(2)
    while frame is not None:
        place = _place(frame.f_code.co_filename, frame.f_lineno)
        if place is not None:
            return f' [{place}]'
        frame = frame.f_back
    return ''


def show(x, caption=None):
    """Hand over an image or every image in a value to the model. A failure prints one line and the code goes on."""
    try:
        _show(x, caption)
    except Exception as error:
        _STDOUT.write(f'show() failed{_show_label(caption)}: {str(error) or type(error).__name__}\n')


class ToolError(Exception):
    """A tool call that failed or was refused."""

    _status = 'failed'

    def __init__(self, message='', code=None, retryable=False, details=None, skill=None, tool=None, invocation_id=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable
        self.details = details
        self.skill = skill
        self.tool = tool
        self.invocation_id = invocation_id

    def __str__(self):
        if self.code:
            text = f'{self.code}: {self.message}'
        else:
            text = self.message
        if self.retryable:
            text += ' [retryable]'
        if self.skill and self.tool:
            text += f' ({self.skill} {self.tool})'
        if self.details is not None:
            try:
                details = json.dumps(self.details, ensure_ascii=False, default=repr)
            except (TypeError, ValueError):
                details = repr(self.details)
            text += f'\ndetails: {details}'
        return text

    def __repr__(self):
        return f'{type(self).__name__}({str(self)!r})'


class OutcomeUnknown(ToolError):
    """A tool call whose outcome could not be confirmed."""

    _status = 'unknown'

    def __init__(self, message='', code=None, retryable=False, details=None, skill=None, tool=None, invocation_id=None):
        super().__init__(message, code=code, retryable=False, details=details, skill=skill, tool=tool, invocation_id=invocation_id)


class ToolStopped(ToolError):
    """A tool call that stopped before it finished: stopped by the skill or the Gateway, or cancelled."""

    _status = 'stopped'


def _error_from_reply(error):
    kind = error.get('kind')
    skill = error.get('skill')
    tool = error.get('tool')
    details = error.get('details')
    if details is not None:
        prefix = f'{skill} {tool}' if skill and tool else ''
        details = _images_from_value(details, prefix, 'error')
    kwargs = {
        'message': error.get('message') or '',
        'code': error.get('code'),
        'retryable': bool(error.get('retryable', False)),
        'details': details,
        'skill': skill,
        'tool': tool,
        'invocation_id': error.get('invocationId'),
    }
    if kind == 'unknown':
        return OutcomeUnknown(**kwargs)
    if kind == 'stopped':
        return ToolStopped(**kwargs)
    return ToolError(**kwargs)


def _rpc(method, params):
    """Send a request to the host and wait for the answer. The calls of several threads go one at a time."""
    global _CALL_SEQ
    main = threading.main_thread().ident
    current = threading.get_ident()
    _hold_interrupts()
    CALL_LOCK.acquire()
    try:
        _release_interrupts()
        if not STATE['running']:
            raise RuntimeError('tools can only be called while code is running')
        if STOPPED and current != main:
            # Only the cleanup of the main thread may still call tools: a thread pool would go on with its next task.
            STOPPED.add(current)
            raise KeyboardInterrupt
        _CALL_SEQ += 1
        call_id = _CALL_SEQ
        message = {'op': 'call', 'id': call_id, 'method': method, 'params': params}
        if STOPPED:
            message['after_stop'] = True
        _send(message)
        while True:
            line = RX.readline()
            if not line:
                raise RuntimeError('the host closed the connection')
            try:
                reply = json.loads(line)
            except ValueError:
                continue
            if reply.get('op') == 'reply' and reply.get('id') == call_id:
                break
        if reply['ok']:
            value = reply.get('value')
            if method == 'tool':
                value = _images_from_value(value, f'{params["skill"]} {params["tool"]}')
            return value
        error = reply['error']
        if error['kind'] == 'interrupted':
            if current != main and main not in STOPPED:
                signal.pthread_kill(main, signal.SIGUSR1)
            STOPPED.add(current)
            raise KeyboardInterrupt
        raise _error_from_reply(error)
    finally:
        CALL_LOCK.release()


def _encode_value(value):
    if isinstance(value, Image):
        encoded = {
            'type': 'image',
            'content_type': value.content_type,
            'data': base64.b64encode(value.data).decode('ascii'),
        }
        for key, item in value.meta.items():
            encoded[key] = _encode_value(item)
        return encoded
    if isinstance(value, dict):
        return {key: _encode_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_encode_value(item) for item in value]
    tolist = getattr(value, 'tolist', None)
    if callable(tolist):
        return _encode_value(tolist())
    json.dumps(value, allow_nan=False)
    return value


_TYPE_NAMES = {
    'string': 'str',
    'number': 'float',
    'integer': 'int',
    'boolean': 'bool',
    'object': 'dict',
}


def _ref_name(ref):
    for prefix in ('#/$defs/', '#/definitions/'):
        if ref.startswith(prefix):
            return ref[len(prefix):]
    return None


def _type_name(name, schema, root, refs):
    if name == 'array':
        items = schema.get('items')
        if isinstance(items, dict):
            element = _type_text(items, root, refs)
            if element != 'any':
                return f'list[{element}]'
        return 'list'
    properties = schema.get('properties')
    if name == 'object' and isinstance(properties, dict) and properties:
        required = schema.get('required')
        optional = set(properties) - set(required if isinstance(required, list) else [])
        fields = (f"{key}{'?' if key in optional else ''}: {_type_text(value, root, refs)}"
                  for key, value in properties.items())
        return f"{{{', '.join(fields)}}}"
    return _TYPE_NAMES.get(name, 'any')


def _type_text(schema, root, refs=()):
    if not isinstance(schema, dict):
        return 'any'
    ref = schema.get('$ref')
    if isinstance(ref, str):
        name = _ref_name(ref)
        if name is None:
            return 'any'
        if ref.startswith('#/$defs/'):
            definitions = root.get('$defs')
        else:
            definitions = root.get('definitions')
        target = definitions.get(name) if isinstance(definitions, dict) else None
        if isinstance(target, dict) and name not in refs:
            return _type_text(target, root, refs + (name,))
        return name
    enum = schema.get('enum')
    if isinstance(enum, list):
        return '|'.join(repr(value) for value in enum)
    for key in ('anyOf', 'oneOf'):
        options = schema.get(key)
        if isinstance(options, list):
            parts = []
            for option in options:
                if isinstance(option, dict) and option.get('type') == 'null':
                    continue
                parts.append(_type_text(option, root, refs))
            return '|'.join(parts) if parts else 'any'
    schema_type = schema.get('type')
    if isinstance(schema_type, list):
        parts = [_type_name(item, schema, root, refs) for item in schema_type if item != 'null']
        return '|'.join(parts) if parts else 'any'
    if isinstance(schema_type, str):
        return _type_name(schema_type, schema, root, refs)
    return 'any'


def _tool_parameters(spec):
    schema = spec.get('input_schema')
    if not isinstance(schema, dict):
        return None
    properties = schema.get('properties')
    if not isinstance(properties, dict):
        return None
    required = schema.get('required')
    required_names = set(required) if isinstance(required, list) else set()
    names = [name for name in properties if name in required_names]
    names.extend(name for name in properties if name not in required_names)
    return schema, properties, required_names, names


def _signature(spec):
    tool_id = spec.get('tool_id', '')
    parameters = _tool_parameters(spec)
    if parameters is None:
        return f'{tool_id}(...)'
    schema, properties, required_names, names = parameters
    parts = []
    for name in names:
        prop = properties.get(name)
        if not isinstance(prop, dict):
            prop = {}
        type_text = _type_text(prop, schema)
        if name in required_names:
            parts.append(f'{name}: {type_text}')
        elif 'default' in prop:
            parts.append(f'{name}: {type_text} = {repr(prop["default"])}')
        else:
            parts.append(f'{name}?: {type_text}')
    return f"{tool_id}({', '.join(parts)})"


def _first_sentence(description):
    if not isinstance(description, str) or not description:
        return ''
    cut = len(description)
    dot = description.find('. ')
    if dot != -1:
        cut = min(cut, dot + 1)
    newline = description.find('\n')
    if newline != -1:
        cut = min(cut, newline)
    return description[:cut]


def _tool_line(spec):
    line = f"  {_signature(spec)}  {spec.get('semantics', '')}"
    sentence = _first_sentence(spec.get('description'))
    if sentence:
        line += f'  {sentence}'
    return line


def _tool_listing(label, specs):
    ordered = sorted(specs, key=lambda spec: spec.get('tool_id', ''))
    noun = 'tool' if len(ordered) == 1 else 'tools'
    lines = [f'{label} ({len(ordered)} {noun})']
    lines.extend(_tool_line(spec) for spec in ordered)
    return '\n'.join(lines)


def _tool_head(spec):
    return f"{_signature(spec)}  {spec.get('semantics', '')}"


def _merge_arguments(name, args, kwargs):
    if len(args) > 1:
        raise TypeError(f'{name}() takes at most one positional argument besides the tool id')
    if args and not isinstance(args[0], dict):
        raise TypeError(f'the positional argument of {name}() must be a dict')
    arguments = {}
    if args:
        arguments.update(args[0])
    arguments.update(kwargs)
    return arguments


class Call:
    """A tool call started with a handle's start()."""

    def __init__(self, skill, tool, call, invocation_id=None):
        self.skill = skill
        self.tool = tool
        self.invocation_id = invocation_id
        self._call = call
        self._status = 'running'
        self._result = None
        self._error = None

    def wait(self, timeout=None):
        if self._status == 'running':
            params = {'call': self._call}
            if timeout is not None:
                params['timeout_ms'] = int(timeout * 1000)
            try:
                reply = _rpc('wait', params)
            except ToolError as error:
                self._error = error
                self._status = error._status
            else:
                if not reply['finished']:
                    raise TimeoutError(f'{self.skill} {self.tool} has not finished after {timeout} s')
                self._result = _images_from_value(reply['outputs'], f'{self.skill} {self.tool}')
                self._status = 'succeeded'
            _rpc('release', {'call': self._call})
        if self._error is not None:
            raise self._error.with_traceback(None)
        return self._result

    def cancel(self):
        if self._status != 'running':
            return self._status
        return _rpc('cancel', {'call': self._call})['status']

    def done(self):
        return self._status != 'running' or _rpc('poll', {'call': self._call})['done']

    def __repr__(self):
        invocation = f', invocation {self.invocation_id}' if self.invocation_id is not None else ''
        return f'Call({self.skill} {self.tool}{invocation}, {self._status})'


class _Skill:
    def __init__(self, skill, specs):
        self._skill = skill
        self._specs = specs
        self._by_id = {spec.get('tool_id'): spec for spec in specs}

    def __repr__(self):
        return _tool_listing(self._skill, self._specs)

    def __getattr__(self, name):
        if name.startswith('_'):
            raise AttributeError(name)
        return _tool_path(self, name)

    def call(self, tool_id, /, *args, **kwargs):
        arguments = _merge_arguments('call', args, kwargs)
        return _rpc('tool', {
            'skill': self._skill,
            'tool': tool_id,
            'arguments': _encode_value(arguments),
        })

    def start(self, tool_id, /, *args, **kwargs):
        arguments = _merge_arguments('start', args, kwargs)
        reply = _rpc('start', {
            'skill': self._skill,
            'tool': tool_id,
            'arguments': _encode_value(arguments),
        })
        return Call(self._skill, tool_id, reply['call'], reply.get('invocation_id'))


def _tool_path(handle, path):
    """The tool or the group of tools at a path. Anything else is an AttributeError, so hasattr() tells the truth."""
    if not any(f"{spec.get('tool_id', '')}.".startswith(f'{path}.') for spec in handle._specs):
        raise AttributeError(
            f'{handle._skill} has no tool or group {path!r}; print(forge.skill("{handle._skill}")) lists the tools')
    return _ToolPath(handle, path)


class _ToolPath:
    def __init__(self, handle, path):
        self._handle = handle
        self._path = path

    def __repr__(self):
        spec = self._spec()
        if spec is not None:
            return _tool_head(spec)
        prefix = self._path + '.'
        specs = [item for item in self._handle._specs if item.get('tool_id', '').startswith(prefix)]
        return _tool_listing(f'{self._handle._skill} {self._path}', specs)

    def __getattr__(self, name):
        if name.startswith('_'):
            raise AttributeError(name)
        return _tool_path(self._handle, f'{self._path}.{name}')

    def __call__(self, *args, **kwargs):
        return self._handle.call(self._path, *args, **kwargs)

    def _spec(self):
        return self._handle._by_id.get(self._path)


class _Forge:
    def skills(self):
        return _rpc('skills', {})

    def skill(self, name):
        return _Skill(name, _rpc('tools', {'skill': name}))


_FORGE = _Forge()


def _print_tool_help(spec):
    print(_tool_head(spec))
    description = spec.get('description')
    if isinstance(description, str) and description:
        print(description)
    parameters = _tool_parameters(spec)
    if parameters is None:
        return
    schema, properties, required_names, names = parameters
    for name in names:
        prop = properties.get(name)
        if not isinstance(prop, dict):
            prop = {}
        type_text = _type_text(prop, schema)
        if name in required_names:
            line = f'  {name} (required): {type_text}'
        else:
            line = f'  {name}: {type_text}'
            if 'default' in prop:
                line += f' = {repr(prop["default"])}'
        description = prop.get('description')
        if isinstance(description, str) and description:
            line += f'  {description}'
        print(line)


def help(x):
    """Print the tools of a handle or group, a tool's documentation, or an object's documentation."""
    if isinstance(x, _ToolPath):
        spec = x._spec()
        if spec is not None:
            _print_tool_help(spec)
            return
        print(repr(x))
        return
    if isinstance(x, _Skill):
        print(repr(x))
        return
    print(pydoc.render_doc(x, renderer=pydoc.plaintext))


def _main():
    for line in RX:
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if message.get('op') == 'exec':
            _run_cell(message)


RX = os.fdopen(3, 'r', encoding='utf-8', newline='\n')
TX = os.fdopen(4, 'w', encoding='utf-8', newline='\n')
os.set_inheritable(3, False)
os.set_inheritable(4, False)

if sys.path:
    sys.path[0] = ''

MODULE = types.ModuleType('__main__')
sys.modules['__main__'] = MODULE
NAMESPACE = MODULE.__dict__
NAMESPACE.update({
    'forge': _FORGE,
    'Image': Image,
    'show': show,
    'ToolError': ToolError,
    'OutcomeUnknown': OutcomeUnknown,
    'ToolStopped': ToolStopped,
    'help': help,
    '__forge_check_stop__': _check_stop,
})

signal.signal(signal.SIGINT, _on_signal)
threading.excepthook = _thread_error

os.dup2(1, 2)
sys.stdout.reconfigure(encoding='utf-8', errors='backslashreplace')
sys.stderr.reconfigure(encoding='utf-8', errors='backslashreplace')
_STDOUT = sys.stdout
_STDERR = sys.stderr

_send({'op': 'ready', 'pid': os.getpid(), 'python': platform.python_version()})

_main()
