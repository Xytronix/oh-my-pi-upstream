# remote: saved conversations

- `op:"sessions"`: search saved OMP conversations on the Supervisor host by
  `query` (title, cwd, model, session id or first prompt), `cwd` substring,
  `limit`. Returns resume-ready `session_id`s for `spawn.sessionId`; these are
  neither live sessions (`list`) nor launch targets (`machines`).
- `op:"session"`: `sessionId` reads one saved conversation's messages from the
  machine that holds it: `machine` if given, else the machine of the live agent
  or job with that session, else the Supervisor host. `limit` caps messages.
  Never accepts a job id.

Session discovery requires registration; host inventory does not register,
probe, or launch an agent. Missing host metadata remains unknown.
