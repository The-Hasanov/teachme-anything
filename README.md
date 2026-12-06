# Teach Me Anything

Learn any technical skill with Claude Code as your teacher, in your browser.

An AI tutor plugin for [Claude Code](https://claude.com/claude-code). It writes a course on any programming language, tool or codebase for you, gives you hands-on exercises checked by tests on your machine, and uses spaced repetition so mistakes don't come back. It runs on your Claude Code subscription: no API key, no extra cost.

<img src="docs/web-lesson.png" width="640" alt="Teach Me Anything in the browser: a question answered right, why it is right, and the path of lessons beside it">

## Quick start

1. Install the plugin in Claude Code:

   ```
   /plugin install teachme-anything --marketplace The-Hasanov/teachme-anything
   ```

2. Tell Claude Code **"teach me &lt;subject&gt;"**, or type `/tutor`. Your browser opens on Teach Me.

3. From there, everything is a click: Continue, Check, Next. Keep Claude Code open while you learn; it is what writes and checks your lessons.

Needs [Node.js](https://nodejs.org) for the page.

## What you get

- **Every course in one place.** Home lists all your courses. One click continues any of them, or starts a new one.
- **A course written for you.** No ready-made courses: yours is planned from your answers and re-planned as you go. Finished it? Press **More lessons** for the next ones.
- **Real practice, in the page.** Exercises open in a built-in code editor: syntax colours for 20 languages, autocomplete, search, undo, and every file of your practice folder in tabs. Run your code from the command box; an error's file and line are one click away and underlined in the editor. Check runs the tests on your machine. Missing tools install in one click.
- **Mistakes fixed for good.** A repeated mistake comes back from a new angle until it sticks.
- **Look back anytime.** Every finished lesson stays one click away on your path, and every reading on its own Readings page.
- **Explore freely.** Read any topic in depth, with no tests: press **Explore** or say "explore &lt;topic&gt;".
- **Learn a codebase.** In a repo, say "teach me this codebase".
- **Build with me.** Run `/teachme-anything:build-with-me` to learn by building a project.
- **Ask anytime.** Ask Claude Code about the step on screen; it sees what you see and never gives the answer away.

## How it works

Claude Code runs the course: it writes the lessons, checks your answers and runs the exercise tests. The lesson page is served from your own machine at `http://127.0.0.1:4747` (or a free port if that one is taken) while Claude Code is open; only your machine can reach it. Close Claude Code and the page says so; start it again and the page carries on where you were.

## Skills

Run with `/teachme-anything:<skill>`, or just say what you want.

| Skill | What it does |
|---|---|
| `teach-codebase` | A course on the repo you are in, with exercises checked by its own tests |
| `build-with-me` | Learn by building a project together, milestone by milestone |
| `explore` | Read any topic in depth, no questions or tests |
| `explain-step` | Explains the current step without giving away the answer |
| `learning-progress` | Accuracy, first-try rate, hints, time and your learning curve |
| `strengths-weaknesses` | What you are strong at and what to practise next |
| `doctor` | Finds why Teach Me is not working and fixes it |

## Privacy

Everything stays on your machine. Nothing is installed without your click, and the tutor never edits your code.

## License

MIT
