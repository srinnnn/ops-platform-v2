// The public workstation has no registered previews. Never forward input to a local project.
export function handleConfigPreview(json, { denied, signedOut }) {
  if (signedOut) return json({ error: { code: 'UNAUTHENTICATED' } }, 401);
  if (denied) return json({ error: { code: 'PERMISSION_DENIED' } }, 403);
  return json({ error: { code: 'RESOURCE_NOT_FOUND' } }, 404);
}
