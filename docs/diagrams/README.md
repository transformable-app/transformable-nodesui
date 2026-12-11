# Agent Plan publishing diagram

Shared diagram for NodesUI and Profile. Agent Plan is the publishing workspace, n8n runs the configured content agent, and any compatible connected Payload site is the destination. Profile is an example target.

- `agent-plan-publishing.svg`: editable vector diagram and static fallback.
- `agent-plan-publishing.png`: static image for sharing and other documentation tools.
- `agent-plan-publishing.gif`: ten-second looping animation for READMEs.

The diagram describes the CMS publishing flow. NodesUI obtains target schema metadata through the companion plugin, sends the task and schema to the n8n agent, validates its proposed content, and writes a target-site draft through the Payload API. Publication follows user approval in Agent Plan. The optional n8n-to-target MCP connection supplies read tools for existing content, media, and relationship IDs; it requires explicit workflow configuration. The target site still enforces its configured access rules.

## Include in either README

Copy the SVG, PNG, and GIF into the other repository's `docs/diagrams/` directory and use:

```markdown
## From Agent Plan to published content

NodesUI's Agent Plan sends a content task to an n8n agent, validates the result, and saves a draft on your connected Payload site. Review and refine the draft, then approve publication. Profile is one example target.

![Agent Plan uses an n8n agent to create a draft on a connected Payload site, then publishes after approval.](docs/diagrams/agent-plan-publishing.gif)

[View the static diagram](docs/diagrams/agent-plan-publishing.svg)
```

An animated GIF embeds as an ordinary Markdown image. Use the static SVG when motion is unnecessary. The GIF provides broad README compatibility without depending on embedded SVG animation or scripts. The static link and descriptive alt text preserve the explanation without motion.

## Regenerate

From the NodesUI repository root, with project dependencies installed and `ffmpeg` on PATH:

```sh
node docs/diagrams/generate-agent-plan.mjs
```

The generator writes all three assets. It uses Sharp to render the SVG frames and ffmpeg to encode the GIF, with temporary frames removed afterward.
