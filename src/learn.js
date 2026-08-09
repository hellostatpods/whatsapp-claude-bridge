import { config } from './config.js'

/**
 * The prompt behind /learn.
 *
 * Deliberately has no distillation engine behind it: the agent gathers and
 * writes using the tools it already has, so this behaves the same whatever
 * directory the chat happens to be in.
 *
 * @param {string} [source] What to learn from. Empty means the conversation.
 */
export function learnPrompt(source) {
  return `Author a new skill and save it under ${config.skillsDir}.

Source: ${source || 'the work we just did in this conversation'}

1. Gather what you need first — read the files, search the tree, fetch the URL,
   or re-read this conversation. Do not guess at commands you have not run.
2. Create ${config.skillsDir}/<name>/SKILL.md with YAML frontmatter:
   - name: lowercase-hyphenated, matching the directory
   - description: ONE sentence under 60 characters stating the capability,
     ending with a period. Count the characters — anything longer is cut off in
     the skill index and will never route.
3. Body, in this order, omitting any section with genuinely nothing in it:
   a title and 2-3 sentences on what it does and does NOT do; "When to Use"
   with concrete trigger phrases; "Prerequisites"; "Procedure" as numbered
   copy-paste-exact steps; "Pitfalls"; "Verification" — one command that proves
   it worked.
4. Keep it narrow and concrete. A skill that covers one job well beats one that
   gestures at five.
5. Reply with just the skill name, its description, and the file path.`
}
