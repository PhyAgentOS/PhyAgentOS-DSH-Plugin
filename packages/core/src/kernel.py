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
import queue
import re
import signal
import sys
import threading
import time
import traceback
import types

# running: a signal may interrupt the code. held: the main thread takes a lock or writes a message,
# so an interrupt waits in pending: raised there, it would leave the lock taken or the line cut.
# stopped: the host has stopped the running code. closed: the host has closed the connection.
STATE = {'running': False, 'held': False, 'pending': False, 'stopped': False, 'closed': False, 'stops': 0}
SEND_LOCK = threading.Lock()
# The calls the code waits for: the thread that waits, and the queue its answer goes to. Changed with CALLS held.
ANSWERS = {}
CALLS = threading.Condition()
RUNS = queue.SimpleQueue()
_CALL_SEQ = 0
_PID = os.getpid()
NAMESPACE = {}
_STDOUT = None
_STDERR = None
_CELL = 0
_CELL_FILE = re.compile(r'^<cell (\d+)>$')


def _on_signal(number, frame):
    """The host stops code with SIGUSR1. SIGINT is an ordinary Ctrl+C, which code may catch and go on."""
    if number == signal.SIGUSR1:
        STATE['stopped'] = True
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
    """Print an uncaught error of a thread, except one that a stop causes. As usual, sys.exit() only ends the thread."""
    thread = getattr(args, 'thread', None)
    old_stop = thread is not None and getattr(thread, '_forge_stops', 0) != STATE['stops']
    if not STATE['stopped'] and not old_stop and args.exc_type is not SystemExit:
        sys.stderr.write(f'Exception in thread {args.thread.name}:\n{_format_error(args.exc_value)}\n')


def _stops_seen():
    """Return the stop generation inherited by the current thread."""
    return getattr(threading.current_thread(), '_forge_stops', 0)


def _unraisable_error(args):
    """Print an error that no code can catch, such as one of a generator being closed, except after a stop."""
    if _stops_seen() == STATE['stops']:
        sys.__unraisablehook__(args)


_start_thread = threading.Thread.start


def _start(self):
    self._forge_stops = _stops_seen()
    _start_thread(self)


threading.Thread.start = _start


def _runs_code(frame):
    while frame is not None and not _CELL_FILE.match(frame.f_code.co_filename):
        frame = frame.f_back
    return frame is not None


def _interrupt_threads():
    """Interrupt older model threads while they are executing Python code."""
    busy = True
    while busy:
        busy = False
        frames = sys._current_frames()
        for thread in threading.enumerate():
            frame = frames.get(thread.ident)
            if thread is threading.main_thread() or getattr(thread, '_forge_stops', 0) == STATE['stops'] or not _runs_code(frame):
                continue
            busy = True
            if frame.f_code.co_filename != __file__:
                ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(thread.ident), ctypes.py_object(KeyboardInterrupt))
        time.sleep(0.05)


def _check_stop():
    if _stops_seen() != STATE['stops']:
        raise KeyboardInterrupt


def _stoppable(source, filename):
    """Insert stop checks so cleanup blocks cannot run after a host stop."""
    tree = ast.parse(source, filename)
    for node in ast.walk(tree):
        for block in (getattr(node, 'finalbody', None), node.body if isinstance(node, ast.ExceptHandler) else None):
            if block:
                call = ast.Expr(ast.Call(ast.Name('__check_stop__', ast.Load()), [], []))
                block.insert(0, ast.fix_missing_locations(ast.copy_location(call, block[0])))
    return tree


def _execute(source):
    filename = f'<cell {_CELL}>'
    linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)
    exec(compile(_stoppable(source, filename), filename, 'exec', dont_inherit=True), NAMESPACE)


def _end_calls():
    """Refuse further calls and wait for those other threads still make; a stop ends them. No signal interrupts."""
    main = threading.get_ident()
    _hold_interrupts()
    with CALLS:
        STATE['running'] = False
        CALLS.wait_for(lambda: all(thread == main for thread, _ in ANSWERS.values()))
    STATE['held'] = STATE['pending'] = False


def _run_cell(message):
    global _CELL
    _CELL += 1
    threading.main_thread()._forge_stops = STATE['stops']
    STATE['stopped'] = False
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
            if not STATE['stopped']:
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
    """Send a request to the host and wait for its answer. Other threads can do the same meanwhile."""
    global _CALL_SEQ
    if os.getpid() != _PID:
        # Answers arrive in the process of the session only.
        raise RuntimeError(
            'tools cannot be called in a child process; use start() or threads to do several things at once')
    if _stops_seen() != STATE['stops'] and threading.current_thread() is not threading.main_thread():
        raise RuntimeError('this thread was started before the code was stopped and cannot call tools; start a new thread or pool')
    answer = queue.SimpleQueue()
    call_id = None
    try:
        _hold_interrupts()
        with CALLS:
            if not STATE['running']:
                raise RuntimeError('tools can only be called while code is running')
            if STATE['closed']:
                raise RuntimeError('the host closed the connection')
            _CALL_SEQ += 1
            call_id = _CALL_SEQ
            ANSWERS[call_id] = (threading.get_ident(), answer)
        _release_interrupts()
        _send({'op': 'call', 'id': call_id, 'method': method, 'params': params})
        reply = answer.get()
    finally:
        _hold_interrupts()
        with CALLS:
            ANSWERS.pop(call_id, None)
            CALLS.notify_all()
        _release_interrupts()
    if reply is None:
        raise RuntimeError('the host closed the connection')
    if reply['ok']:
        value = reply.get('value')
        if method == 'tool':
            value = _images_from_value(value, f'{params["skill"]} {params["tool"]}')
        return value
    error = reply['error']
    if error['kind'] == 'interrupted':
        STATE['stopped'] = True
        raise KeyboardInterrupt
    raise _error_from_reply(error)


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
        if isinstance(ref, str) and ref.startswith(prefix):
            return ref[len(prefix):]
    return None


def _resolve(schema, root, refs):
    """A schema with $ref followed and null set aside: the schema, the names followed, whether null is allowed."""
    if not isinstance(schema, dict):
        return {}, refs, False
    ref = schema.get('$ref')
    name = _ref_name(ref)
    if name is not None and name not in refs:
        definitions = root.get('$defs' if ref.startswith('#/$defs/') else 'definitions')
        target = definitions.get(name) if isinstance(definitions, dict) else None
        if isinstance(target, dict):
            beside = {key: value for key, value in schema.items() if key != '$ref'}
            return _resolve({**target, **beside}, root, refs + (name,))
    types = schema.get('type')
    if isinstance(types, list) and 'null' in types:
        types = [item for item in types if item != 'null']
        schema = {**schema, 'type': types[0] if len(types) == 1 else types}
        return schema, refs, 'enum' not in schema
    for key in ('anyOf', 'oneOf'):
        options = schema.get(key)
        if isinstance(options, list):
            rest = [option for option in options if not (isinstance(option, dict) and option.get('type') == 'null')]
            nullable = len(rest) < len(options)
            if len(rest) == 1 and isinstance(rest[0], dict):
                beside = {item: value for item, value in schema.items() if item != key}
                schema, refs, inner = _resolve({**rest[0], **beside}, root, refs)
                return schema, refs, nullable or inner
            return {**schema, key: rest}, refs, nullable
    return schema, refs, False


def _fields(schema):
    """The fields an object schema declares, as (name, schema, required), or None when it declares none."""
    properties = schema.get('properties') if isinstance(schema, dict) else None
    if not isinstance(properties, dict):
        return None
    required = schema.get('required')
    if not isinstance(required, list):
        required = []
    return [(name, value, name in required) for name, value in properties.items()]


def _type_name(name, schema, root, refs):
    if name == 'array':
        element = _type_text(schema.get('items'), root, refs)
        return 'list' if element == 'any' else f'list[{element}]'
    fields = _fields(schema)
    if name == 'object' and fields:
        parts = (f"{key}{'' if required else '?'}: {_type_text(value, root, refs)}" for key, value, required in fields)
        return f"{{{', '.join(parts)}}}"
    return _TYPE_NAMES.get(name, 'any')


def _type_text(schema, root, refs=()):
    schema, refs, _ = _resolve(schema, root, refs)
    if '$ref' in schema:
        return _ref_name(schema['$ref']) or 'any'
    if 'const' in schema:
        return repr(schema['const'])
    enum = schema.get('enum')
    if isinstance(enum, list):
        return '|'.join(repr(value) for value in enum)
    for key in ('anyOf', 'oneOf'):
        if key in schema:
            return '|'.join(_type_text(option, root, refs) for option in schema[key]) or 'any'
    types = schema.get('type')
    names = types if isinstance(types, list) else [types]
    return '|'.join(_type_name(name, schema, root, refs) for name in names) or 'any'


def _signature(spec):
    tool_id = spec.get('tool_id', '')
    schema = spec.get('input_schema')
    fields = _fields(schema)
    if fields is None:
        return f'{tool_id}(...)'
    parts = []
    for name, value, required in sorted(fields, key=lambda field: not field[2]):
        type_text = _type_text(value, schema)
        if required:
            parts.append(f'{name}: {type_text}')
        elif isinstance(value, dict) and 'default' in value:
            parts.append(f'{name}: {type_text} = {value["default"]!r}')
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
    noun = 'tool' if len(specs) == 1 else 'tools'
    return '\n'.join([f'{label} ({len(specs)} {noun})', *map(_tool_line, specs)])


_COMPARISONS = {'exclusiveMinimum': '>', 'minimum': '>=', 'exclusiveMaximum': '<', 'maximum': '<='}
_NOT_RULES = {
    'type', 'const', 'enum', 'properties', 'required', 'items', 'title', '$ref', '$schema', '$defs', 'definitions',
}


def _rules(schema, root, refs):
    """What a schema asks of a value besides its type. A rule without a short form is given as the skill wrote it."""
    rules = [f'{sign} {schema[key]}' for key, sign in _COMPARISONS.items() if key in schema]
    for key, value in schema.items():
        if key in _COMPARISONS or key in _NOT_RULES or (key == 'additionalProperties' and isinstance(value, bool)):
            continue
        rules.append(f'{key} {json.dumps(value, ensure_ascii=False)}')
    if 'items' in schema:
        items, refs, _ = _resolve(schema['items'], root, refs)
        rules.extend(f'each {rule}' for rule in _rules(items, root, refs))
    return rules


def _help_line(head, schema, root, refs=()):
    """`head`, then the default, the rules and the description of its schema."""
    schema = dict(schema)
    if 'default' in schema:
        head += f' = {schema.pop("default")!r}'
    description = schema.pop('description', None)
    rules = _rules(schema, root, refs)
    if rules:
        head += f"  ({', '.join(rules)})"
    return f'{head}  {description}' if description else head


def _help_type(schema, root, refs):
    """A type, and the lines for the fields inside it when naming them in the type would leave something out."""
    schema, refs, nullable = _resolve(schema, root, refs)
    text = _type_text(schema, root, refs)
    lines = []
    if schema.get('type') == 'array':
        element, lines = _help_type(schema.get('items'), root, refs)
        if element != 'any':
            text = f'list[{element}]'
    elif _fields(schema):
        lines = _help_fields(schema, root, refs)
        if text == f"{{{', '.join(lines)}}}":
            lines = []
        else:
            text = 'dict'
    return f'{text}|None' if nullable else text, lines


def _help_fields(schema, root, refs=()):
    lines = []
    for name, value, required in _fields(schema) or ():
        text, inside = _help_type(value, root, refs)
        value, inner_refs, _ = _resolve(value, root, refs)
        lines.append(_help_line(f"{name}{'' if required else '?'}: {text}", value, root, inner_refs))
        lines.extend(f'  {line}' for line in inside)
    return lines


def _tool_help(spec):
    """All a skill says about a tool, one line per field."""
    lines = [f"{spec.get('tool_id', '')}  {spec.get('semantics', '')}"]
    if spec.get('description'):
        lines.append(spec['description'].strip())
    for part in ('input', 'output'):
        schema = spec.get(f'{part}_schema') or {}
        head = _help_line(f'{part}:', schema, schema)
        fields = _help_fields(schema, schema)
        if fields or head != f'{part}:':
            lines.append(head)
            lines.extend(f'  {line}' for line in fields)
        elif part == 'input':
            lines.append('input: not declared' if _fields(schema) is None else 'input: none')
    return '\n'.join(lines)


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
                # Without an answer another thread has taken the result: it is in this object already.
                if reply is not None:
                    if not reply['finished']:
                        raise TimeoutError(f'{self.skill} {self.tool} has not finished after {timeout} s')
                    self._result = _images_from_value(reply['outputs'], f'{self.skill} {self.tool}')
                    self._status = 'succeeded'
            _rpc('release', {'call': self._call})
        if self._error is not None:
            raise self._error.with_traceback(None)
        return self._result

    def cancel(self):
        reply = _rpc('cancel', {'call': self._call}) if self._status == 'running' else None
        return self._status if reply is None else reply['status']

    def done(self):
        reply = _rpc('poll', {'call': self._call}) if self._status == 'running' else None
        return reply is None or reply['done']

    def __repr__(self):
        invocation = f', invocation {self.invocation_id}' if self.invocation_id is not None else ''
        return f'Call({self.skill} {self.tool}{invocation}, {self._status})'


class _Skill:
    def __init__(self, skill, specs):
        self._skill = skill
        self._specs = sorted(specs, key=lambda spec: spec.get('tool_id', ''))

    def __repr__(self):
        return _tool_listing(self._skill, self._specs)

    def __getattr__(self, name):
        if name.startswith('_'):
            raise AttributeError(name)
        return _tool_path(self, name)

    def call(self, tool_id, /, *args, **kwargs):
        """Call a tool by its id, wait until it has finished and return its outputs.
        Pass the tool's arguments by keyword, or in a dict for names that are not Python names."""
        arguments = _merge_arguments('call', args, kwargs)
        return _rpc('tool', {
            'skill': self._skill,
            'tool': tool_id,
            'arguments': _encode_value(arguments),
        })

    def start(self, tool_id, /, *args, **kwargs):
        """Start a tool by its id and return at once. Pass its arguments by keyword or in a dict, as for call().
        On the returned object, wait(timeout=None) returns the outputs, cancel() stops the tool
        and done() tells whether it has finished."""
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
        self._specs = [spec for spec in handle._specs if spec.get('tool_id') == path] or [
            spec for spec in handle._specs if spec.get('tool_id', '').startswith(f'{path}.')]

    def __repr__(self):
        spec = self._specs[0]
        if spec.get('tool_id') == self._path:
            return f"{_signature(spec)}  {spec.get('semantics', '')}"
        return _tool_listing(f'{self._handle._skill} {self._path}', self._specs)

    def __getattr__(self, name):
        if name.startswith('_'):
            raise AttributeError(name)
        return _tool_path(self._handle, f'{self._path}.{name}')

    def __call__(self, *args, **kwargs):
        return self._handle.call(self._path, *args, **kwargs)


class _Forge:
    def skills(self):
        return _rpc('skills', {})

    def skill(self, name):
        return _Skill(name, _rpc('tools', {'skill': name}))


_FORGE = _Forge()


def help(x):
    """Print a tool in detail, every tool of a handle or a group in detail, or an object's documentation."""
    if isinstance(x, (_Skill, _ToolPath)):
        print('\n\n'.join(map(_tool_help, x._specs)))
    else:
        print(pydoc.render_doc(x, renderer=pydoc.plaintext))


def _read_host():
    """Hand each answer to the thread that waits for it, and the code to run to the main thread."""
    for line in RX:
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if message.get('op') == 'exec':
            RUNS.put(message)
        elif message.get('op') == 'stop':
            STATE['stops'] += 1
            _start_thread(threading.Thread(target=_interrupt_threads, daemon=True))
            signal.pthread_kill(threading.main_thread().ident, signal.SIGUSR1)
        elif message.get('op') == 'reply':
            # Nobody waits any more when a stop came first.
            waiting = ANSWERS.get(message['id'])
            if waiting is not None:
                waiting[1].put(message)
    with CALLS:
        STATE['closed'] = True
        for _, answer in ANSWERS.values():
            answer.put(None)
    RUNS.put(None)


def _main():
    threading.Thread(target=_read_host, daemon=True).start()
    while (message := RUNS.get()) is not None:
        _run_cell(message)


RX = os.fdopen(3, 'r', encoding='utf-8', newline='\n')
TX = os.fdopen(4, 'w', encoding='utf-8', newline='\n')
os.set_inheritable(3, False)
os.set_inheritable(4, False)

if sys.path:
    sys.path[0] = ''

MODULE = types.ModuleType('__main__')
sys.modules['__main__'] = MODULE
# The code has forge already, but may import it all the same.
sys.modules['forge'] = _FORGE
NAMESPACE = MODULE.__dict__
NAMESPACE.update({
    'forge': _FORGE,
    'Image': Image,
    'show': show,
    'ToolError': ToolError,
    'OutcomeUnknown': OutcomeUnknown,
    'ToolStopped': ToolStopped,
    'help': help,
    '__check_stop__': _check_stop,
})

# Set here and not by the host, which looks up the program that starts the sandbox on PATH: code can write to this directory.
os.environ['PATH'] = os.pathsep.join(filter(None, (os.path.dirname(sys.executable), os.environ.get('PATH'))))

signal.signal(signal.SIGINT, _on_signal)
threading.excepthook = _thread_error
sys.unraisablehook = _unraisable_error

os.dup2(1, 2)
sys.stdout.reconfigure(encoding='utf-8', errors='backslashreplace')
sys.stderr.reconfigure(encoding='utf-8', errors='backslashreplace')
_STDOUT = sys.stdout
_STDERR = sys.stderr

_send({'op': 'ready', 'pid': os.getpid(), 'python': platform.python_version()})

_main()
