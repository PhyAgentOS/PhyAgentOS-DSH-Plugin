export const ESCALATION_TARGETS = ['workspace-write', 'danger-full-access']
export function validateEscalationArgs(sandboxPermissions, justification) {
  if (sandboxPermissions !== undefined && justification === undefined) throw Object.assign(new Error('justification required'), { code: 'SANDBOX_ESCALATION_INVALID_ARGUMENT' })
  if (justification !== undefined && sandboxPermissions === undefined) throw Object.assign(new Error('sandbox_permissions required'), { code: 'SANDBOX_ESCALATION_INVALID_ARGUMENT' })
  if (justification !== undefined && justification.trim() === '') throw Object.assign(new Error('empty justification'), { code: 'SANDBOX_ESCALATION_INVALID_ARGUMENT' })
}
export async function approveEscalation(request) { return request.requestedMode }
export function sandboxDenialMarker(mode) { return `[sandbox: file access denied under ${mode} mode]` }
