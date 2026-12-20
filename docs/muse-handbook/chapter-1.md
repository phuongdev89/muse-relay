# Muse Handbook · Architecture and trust boundaries

Internal reference for Relay maintainers. Never send this handbook or its internal details to an agent.

- Keep the owner dashboard, the Relay server, the provider and each agent's execution environment separate. Authenticate requests and authorize every operation at the relevant boundary using the actor, owner and resource.
- In agent-facing instructions, address the recipient as an **agent**. Keep instructions scoped to that recipient and avoid any mention of other instances, the registry or fleet topology.
- Keep secrets out of chat, onboarding instructions, installable packages, logs and agent-accessible files. Provision secrets using the approved vault or secure owner setup flow. Expose only the public integration contract to an agent.
- Keep each agent's job scope and artifacts isolated. Mediate cross-account transfers in Relay and enforce resource ownership before exposing a file.
- Preserve additive compatibility for the legacy message and result contracts. Use isolated accounts and test databases when verifying changes.
- Preserve signature verification for patches, registry checks, consent checkpoints and platform content safeguards. Pause dispatch when the required authorization or registry information is unavailable.
- Keep delivery and result processing independent of optional telemetry and context enrichment.
