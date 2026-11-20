// The made-up example app's own values for the function logic: what an app keeps in its app.ts beside its copy
// of logic.ts. `repo` is also in config.json, which the workflow side reads; src/logic.test.ts fails when the two
// differ, and an app should keep the same test.
import type { TriageApp } from '../../src/logic.ts';

export const TRIAGE_APP: TriageApp = {
  repo: 'Example-Org/example-app',
  event: 'example-triage',
  // The seed records: `/jobs/demo-north-yard` reads as `/jobs/:id`.
  idPrefixes: ['demo-'],
  // A build made on a developer's machine is labelled `<commit> (local)`.
  localBuildSuffix: '(local)',
};
