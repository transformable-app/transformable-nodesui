import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

// Run from the repository root: node docs/diagrams/generate-agent-plan.mjs
// Requires the project's sharp dependency and ffmpeg on PATH.
const output = path.dirname(fileURLToPath(import.meta.url))
const colors = { ink: '#f4f3ec', muted: '#a7b2bd', line: '#41515d', green: '#c6f36b', coral: '#ff987e', blue: '#8acbff' }
const text = (x, y, value, size = 18, fill = colors.ink, extra = '') => `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" ${extra}>${value}</text>`
const paths = [
  'M352 262 H448',
  'M448 340 H352',
  'M752 262 H848',
  'M200 470 V558 Q200 574 216 574 H984 Q1000 574 1000 558 V470',
  'M260 470 V650 Q260 666 276 666 H1044 Q1060 666 1060 650 V470',
]
const steps = [
  ['01 / PLAN', 'Describe the content and choose a connected Payload site.'],
  ['02 / GENERATE', 'Agent Plan invokes the configured n8n agent.'],
  ['03 / DRAFT', 'NodesUI validates the result and saves a target-site draft.'],
  ['04 / PUBLISH', 'Review in Agent Plan. Approve to publish on the target site.'],
]

function svg(frame = null) {
  const active = frame === null ? -1 : Math.floor(frame / 20) % 4
  const phase = frame === null ? 0 : (frame % 20) / 20
  const pulse = (index, color) => frame !== null && ((active === 1 && index === 0) || (active === 2 && (index === 1 || index === 3)) || (active === 3 && index === 4))
    ? `<path d="${paths[index]}" fill="none" stroke="${color}" stroke-width="5" stroke-linecap="round" pathLength="100" stroke-dasharray="8 92" stroke-dashoffset="${-phase * 92}"/>` : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="820" viewBox="0 0 1200 820" role="img" aria-labelledby="title desc">
  <title id="title">Agent Plan: from a content idea to a published Payload page</title>
  <desc id="desc">In NodesUI, Agent Plan sends a task and site schema to an n8n agent. The agent returns proposed content. NodesUI validates and saves a draft directly to the connected Payload site, then publishes after user approval. Profile is one example target. Optional read-only MCP tools let the agent find existing target content and media.</desc>
  <defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1 L9 5 L1 9" fill="none" stroke="${colors.muted}" stroke-width="1.5"/></marker></defs>
  <rect width="1200" height="820" rx="22" fill="#10191f"/>
  <g font-family="'Avenir Next', 'Trebuchet MS', sans-serif">
  ${text(48, 48, 'NODESUI / AGENT PLAN', 14, colors.green, 'letter-spacing="2.5" font-weight="700"')}
  ${text(48, 100, 'One plan. Any connected Payload site.', 37, colors.ink, 'font-weight="700"')}
  ${text(48, 134, 'Turn a content brief into a reviewed, published page with an n8n agent.', 20, colors.muted)}

  <rect x="48" y="192" width="304" height="278" rx="16" fill="#202d28" stroke="${colors.green}" stroke-width="1.5"/>
  ${text(72, 227, 'NODESUI', 13, colors.green, 'letter-spacing="2" font-weight="700"')}
  ${text(72, 275, 'Agent Plan', 34, colors.ink, 'font-weight="700"')}
  ${text(72, 313, 'Your publishing workspace', 17, colors.green)}
  <path d="M72 336 H328" stroke="#415344"/>
  ${text(72, 369, 'Set the brief + target site', 18)}
  ${text(72, 402, 'Review and refine the draft', 18)}
  ${text(72, 435, 'Approve publication', 18)}

  <rect x="448" y="192" width="304" height="278" rx="16" fill="#24272b" stroke="#625149"/>
  ${text(472, 227, 'EXECUTION', 13, colors.coral, 'letter-spacing="2" font-weight="700"')}
  ${text(472, 275, 'n8n agent', 34, colors.ink, 'font-weight="700"')}
  ${text(472, 313, 'The content generation workflow', 17, colors.coral)}
  <path d="M472 336 H728" stroke="#514a44"/>
  ${text(472, 369, 'Run AI models + tools', 18)}
  ${text(472, 402, 'Use the target site schema', 18)}
  ${text(472, 435, 'Return proposed content', 18)}

  <rect x="848" y="192" width="304" height="278" rx="16" fill="#1c2933" stroke="#416078"/>
  ${text(872, 227, 'DESTINATION', 13, colors.blue, 'letter-spacing="2" font-weight="700"')}
  ${text(872, 275, 'Payload site', 32, colors.ink, 'font-weight="700"')}
  ${text(872, 313, 'Profile, or your own Payload site', 16, colors.blue)}
  <path d="M872 336 H1128" stroke="#3c5060"/>
  ${text(872, 369, 'Expose schema via companion', 17)}
  ${text(872, 402, 'Store pages + media', 18)}
  ${text(872, 435, 'Serve the published content', 17)}

  <g fill="none" stroke="${colors.line}" stroke-width="2" marker-end="url(#arrow)">
  ${paths.map((d, i) => `<path d="${d}" ${i === 2 ? 'stroke-dasharray="5 5"' : ''}/>`).join('')}
  </g>
  ${pulse(0, colors.green)}${pulse(1, colors.coral)}${pulse(3, colors.green)}${pulse(4, colors.blue)}
  ${text(400, 237, 'Task +', 13, colors.muted, 'text-anchor="middle"')}
  ${text(400, 253, 'schema', 13, colors.muted, 'text-anchor="middle"')}
  ${text(400, 368, 'Proposed', 13, colors.muted, 'text-anchor="middle"')}
  ${text(400, 384, 'content', 13, colors.muted, 'text-anchor="middle"')}
  ${text(800, 237, 'MCP reads', 12, colors.muted, 'text-anchor="middle"')}
  ${text(800, 288, '(optional)', 12, colors.muted, 'text-anchor="middle"')}

  <rect x="365" y="538" width="470" height="66" rx="12" fill="#10191f"/>
  ${text(600, 564, 'VALIDATE + SAVE DRAFT', 16, colors.green, 'text-anchor="middle" font-weight="700" letter-spacing="1"')}
  ${text(600, 589, 'NodesUI writes directly to the target Payload API', 16, colors.muted, 'text-anchor="middle"')}
  <rect x="365" y="630" width="470" height="66" rx="12" fill="#10191f"/>
  ${text(600, 656, 'APPROVE → PUBLISH', 16, colors.blue, 'text-anchor="middle" font-weight="700" letter-spacing="1"')}
  ${text(600, 681, 'Agent Plan publishes after your approval', 16, colors.muted, 'text-anchor="middle"')}

  <path d="M48 727 H1152" stroke="#34414a"/>
  ${text(48, 760, frame === null ? 'IDEA → AGENT → DRAFT → APPROVAL → LIVE' : steps[active][0], 14, colors.green, 'letter-spacing="1.3" font-weight="700"')}
  ${text(48, 790, frame === null ? 'Connect a compatible Payload site with the companion plugin and scoped API credentials.' : steps[active][1], 18, colors.muted)}
  </g></svg>`
}

writeFileSync(path.join(output, 'agent-plan-publishing.svg'), svg())
await sharp(Buffer.from(svg())).png().toFile(path.join(output, 'agent-plan-publishing.png'))
const frames = mkdtempSync(path.join(tmpdir(), 'agent-plan-diagram-'))
try {
  for (let i = 0; i < 80; i++) {
    await sharp(Buffer.from(svg(i))).resize(1000).png().toFile(path.join(frames, `${String(i).padStart(3, '0')}.png`))
  }
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', '8', '-i', path.join(frames, '%03d.png'), '-filter_complex', '[0:v]split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=3', '-loop', '0', path.join(output, 'agent-plan-publishing.gif')])
} finally {
  rmSync(frames, { recursive: true, force: true })
}
console.log('Created SVG, PNG, and animated GIF in', output)
