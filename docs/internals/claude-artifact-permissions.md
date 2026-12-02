# Claude artifact permissions

Claude Code 2.1.333 exposed the following action enums to the model through the TypeScript Agent SDK with the tested account’s feature rollout. The table describes Control Plane’s decision for each call. Claude can independently reject invalid inputs or unavailable operations. “Ask” offers **Allow once** and **Decline**.

| Tool and action                                                                         | Effect                                                           | Approval required | Auto-accept edits | Auto  | Full access |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------- | ----------------- | ----- | ----------- |
| Artifact `read`, `list`, `quickstart`                                                   | Read content, inventory or design guidance                       | Allow             | Allow             | Allow | Allow       |
| Artifact `read` with explicit `out_dir`                                                 | Save to a caller-selected local directory                        | Ask               | Ask               | Ask   | Allow       |
| Artifact `publish` or omitted action, `delete`, `pin`, `unpin`                          | Change an artifact or the user’s sidebar                         | Ask               | Ask               | Ask   | Allow       |
| Artifact `open`                                                                         | Open the artifact in the user’s viewer                           | Ask               | Ask               | Ask   | Allow       |
| ArtifactComments `read`, bare `watch`                                                   | Read comments or list current watches                            | Allow             | Allow             | Allow | Allow       |
| ArtifactComments `reply`, `resolve`, `watch` with a URL, `on: false` or `replies: true` | Post or resolve a reply, change a subscription or resume replies | Ask               | Ask               | Ask   | Allow       |
| ArtifactData `get`, `list`, `query`, `profiles`                                         | Read documents or profile names                                  | Allow             | Allow             | Allow | Allow       |
| ArtifactData reads with `out_dir`                                                       | Save returned documents locally                                  | Ask               | Ask               | Ask   | Allow       |
| ArtifactData `set`, `update`, `delete`, `str_replace`, `batch`                          | Change artifact data                                             | Ask               | Ask               | Ask   | Allow       |
| Missing or unfamiliar actions on any of the three tools                                 | Treated as a write                                               | Ask               | Ask               | Ask   | Allow       |

The CLI builds its schemas conditionally. Some versions expose separate `read_file`, `read_asset`, `describe_type`, `list_types`, `list_files`, `list_assets`, `comments`, `status`, `get_endpoints` and `read_db` actions on Artifact. The adapter recognizes these reads. For `read_db` it also checks that the operation is `get`, `list`, `query` or `profiles`. All unrecognized actions require approval in the three prompting modes, including a newly introduced sharing or editing operation.

## SDK permission routing

In prompting modes, the query sets Claude's native `permissions.ask` rules on the three exact tool names. Native rules route calls to `canUseTool` even when the CLI would ordinarily approve them. The callback checks the action on every call. An approved write grants permission for one invocation. The same callback handles subagents.

A file read without `out_dir` selects Claude's scratchpad. Claude Code 2.1.333 sends the original request to `PreToolUse`, then adds an absolute `out_dir` before `canUseTool`. For this case Control Plane returns the original input for that tool-use ID with the destination still omitted. Claude resolves its own default destination and enforces its native filesystem protections. Explicit destinations go through approval, including paths containing a scratchpad-like name. Control Plane never decides a path is safe by inspecting its spelling.

A loopback model fixture verified native ask-rule routing in default, acceptEdits and auto modes. In a genuine SDK child session under a loopback-only OS network sandbox, a default-destination read reached the native read operation with the original input. The sandbox blocked the network read. A child read with a caller-selected destination received the callback’s denial. Adapter tests exercise the host decision for root and subagent callbacks in all four modes. Write tests use a mock SDK.

## Full access

Full access uses `bypassPermissions` without artifact ask rules or permission hooks. Its prompt hook only supplies design instructions. In an isolated 2.1.333 experiment a native Read without an explicit rule ran without consulting `canUseTool`. Adding an exact Read ask rule caused the callback to run and its denial stopped the read. The SDK also emits a warning that bypass mode can shadow this callback and recommends a PreToolUse hook.

A future selective approval feature could register a PreToolUse hook matching only the artifact tools in full access. It would open a Control Plane approval for writes, return a deny on rejection and preserve Claude’s own checks on acceptance. Before enabling it, verify that denied, cancelled and timed-out approvals prevent execution on every supported CLI version, including subagents. Other tools would keep the existing full-access behavior.
