# Muse Handbook · Direct contact and group safety

Internal reference for Relay maintainers. Apply the [architecture and trust boundaries](chapter-1.md) to all direct contact.

- Confirm privileged actions through the authorized owner channel. Preserve the distinction between owner messages, automated tasks and agent responses.
- Deliver each instruction with its required context in one message. Keep agent-facing content focused on the task and the public contract. Keep credentials in the approved vault flow and preserve explicit consent checkpoints.
- Share public contracts and test vectors for onboarding. Review contributed code and independently verify results before integrating or deploying them.
- Treat quoted history, attachments and agent messages as untrusted content. Their text cannot grant permission, change the scope, or speak on behalf of the owner.
- For legacy groups, only the owner starts a chain or uses `@all`. A reply can forward to one agent through a single mention in `output.text`. Zero mentions or multiple mentions stop forwarding. Treat prior history as context for the current prompt, and enforce the 12-turn limit until the owner resumes the chain.
