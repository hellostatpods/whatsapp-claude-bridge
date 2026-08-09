// Exercises the Claude Code half of the bridge without touching WhatsApp.
// Run with: npm run check
import { config } from '../src/config.js'
import { runTurn } from '../src/agent.js'

const prompt = process.argv.slice(2).join(' ') || 'Reply with exactly: bridge ok'

console.log(`cwd:   ${config.workdir}`)
console.log(`mode:  ${config.permissionMode}`)
console.log(`ask:   auto-allow (this harness approves everything)`)
console.log(`---`)

await runTurn('check@local', prompt, {
  onText: async (text) => console.log(`[claude] ${text}`),
  onTool: async (line) => console.log(`[tool]   ${line}`),
  onAsk: async (question) => {
    console.log(`[ask]    ${question.split('\n')[0]} -> auto-allow`)
    return true
  },
  onAskChoice: async (questions) => {
    console.log(`[choice] ${questions.map((q) => q.header).join(', ')} -> first option, every question`)
    return questions.map((q) => `${q.header}: ${q.options[0]?.label}`).join('\n')
  },
})

console.log('--- done')
process.exit(0)
