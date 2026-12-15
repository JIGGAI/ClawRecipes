// Deliberately read only explicit, non-secret runner identity fields. No JWT requests.
const identityKeys = [
  'GITHUB_ACTIONS', 'GITHUB_REPOSITORY', 'GITHUB_REPOSITORY_ID',
  'GITHUB_REPOSITORY_OWNER', 'GITHUB_REPOSITORY_OWNER_ID',
  'GITHUB_WORKFLOW_REF', 'GITHUB_WORKFLOW_SHA', 'GITHUB_REF', 'GITHUB_SHA',
  'GITHUB_EVENT_NAME', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT',
  'RUNNER_ENVIRONMENT', 'RUNNER_OS', 'RUNNER_ARCH',
];
export function publishIdentity(env) {
  return Object.fromEntries(identityKeys.map(key => [key, env[key] ?? '(unset)']));
}
if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  console.log('[publish identity] ' + JSON.stringify(publishIdentity(process.env)));
}
