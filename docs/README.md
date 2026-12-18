# Documentation

Current references were reconciled against `a2c59ad` (8.7.24) on 2026-11-30. Source and
configuration govern behavior. Roadmap acceptance criteria describe intended work.

| Need                                                        | Reference                                                                                                                    |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Install, features, screenshots                              | [Root README](../README.md)                                                                                                  |
| Detailed format support matrix                              | [Format support](format-support.md)                                                                                          |
| Review workflow and product limits                          | [Product guide](product.md)                                                                                                  |
| Development, tests, cleanup, contribution                   | [Contributing](../CONTRIBUTING.md)                                                                                           |
| Runtime, data flow and source ownership                     | [Architecture](architecture.md)                                                                                              |
| Image worker limits and cancellation                        | [Native media scheduling](native-media-executor.md)                                                                          |
| Filesystem trust boundary and registered commands           | [Folder session authority](../.agent/architecture/folder-session-authority.md)                                               |
| Effective window/plugin/asset permissions and remaining gap | [Access matrix](../.agent/access-matrix.md)                                                                                  |
| Storage inventory, cleanup, recovery and hosted retention   | [Storage closeout](LIFECYCLE.md#definition-of-done-and-storage-closeout), [retention policy](LIFECYCLE.md#data-and-archival) |
| Release automation, limitations and archival                | [Lifecycle policy](LIFECYCLE.md)                                                                                             |
| Reasons for architectural boundaries                        | [Decision records](adr/README.md)                                                                                            |
| Agent lifecycle and gates                                   | [AGENTS.md](../AGENTS.md), [agent workflow](../.agent/ANTIGRAVITY.md)                                                        |
| Fixture provenance and evidence limits                      | [Pinned media corpus](../test-corpus/README.md)                                                                              |
| Current plan statuses and future work                       | [Roadmap index](../.agent/roadmap/README.md)                                                                                 |
| Deferred work and project backlog                           | [BACKLOG.md](../BACKLOG.md) (`node scripts/backlog.mjs`)                                                                     |

## Historical material

The July audits, original numerical plans (01–49), and original specification bodies retained
under current status headers are design history. Their “current code” sections refer to their
writing baseline. They retain the original implementation context. Read the roadmap index and
current source before selecting work. The October audit retains research provenance and a dated
implementation reconciliation. Runtime and performance certification require separate evidence.

The [February state archive](../.agent/archives/STATE_HISTORY_FEB_2026.md) contains legacy web and
monorepo history. Use the current references above for this desktop repository's architecture and commands.

## Keeping references current

Update the smallest authoritative page when changing behavior. Keep executable commands in
`package.json`, permissions in Tauri configuration/backend policy, and fixture facts in the corpus
manifest. Link those owners to keep inventories maintainable. Record decisions with status,
context, consequences, and source evidence. Retain superseded reasoning with a replacement link.
Never promote a plan to complete solely because adjacent code or fixtures exist.
