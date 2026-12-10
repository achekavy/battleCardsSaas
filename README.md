# Battlecards SaaS

**Real-time competitive battlecards for sales calls.** When a prospect says *"Optimove is cheaper"* on a Google Meet call, the sales rep sees a ready-made answer within about two seconds, and the prospect never sees it, even during screen sharing.

> Status: early pilot. Chrome extension v0.4.0 (Mac, Google Meet). Built by a sales team owner together with AI coding agents.

## The problem

Competitor comparisons come up suddenly on sales calls, and the rep has to answer right away. Experienced reps remember the arguments. New ones don't. Sales teams have high turnover, so new reps join calls before their training is done and lose deals on comparisons.

Battlecards (short prepared answers about each competitor) already exist in most sales teams. They usually sit in a wiki that nobody opens during a live call.

## The solution

A product that puts the right battlecard where the sale is happening. The first surface is the live call:

1. The rep turns on the assistant in a Google Meet call (Chrome extension).
2. The extension transcribes both sides of the call in real time.
3. When the **prospect** names a competitor or compares on price, integrations, or features, the matching card appears in a floating hint window.
4. Hints follow strict privacy rules: they hide automatically when the rep shares a window or the whole screen, so the prospect never sees them.

```mermaid
flowchart LR
    A[Call audio<br/>prospect + rep tracks] --> B[Real-time transcription<br/>AssemblyAI streaming]
    B --> C[Moment recognition<br/>competitor + topic in prospect's speech]
    C --> D[Hint window<br/>prepared battlecard]
    E[Screen share tracking] -->|hide when shared| D
```

### Design principles

1. **Speed first on live calls.** Card text is prepared in advance. Nothing is generated during the call, so the hint appears in under 2 seconds.
2. **Never embarrass the rep.** The prospect never sees hints, including during screen sharing. Better to skip a hint than to leak it. The product must be safe for any rep, not just a careful one.
3. **First result from public data.** A new company enters its domain and gets its first battlecards for 3–4 competitors in 1–2 minutes (planned).
4. **Strict data isolation between companies.** Customers may compete with each other, so every company sees only its own cards, calls, and settings.
5. **A methodology, not a construction kit.** The product follows a [battlecard standard](docs/battlecard-standard.md) based on sales best practices, so card quality doesn't depend on how well a sales manager knows the method.

## Who it's for

- **Sales reps** (SDR/BDR, AE), especially new ones: get a ready answer at the moment of comparison.
- **Heads of sales**: train the team on battlecards and review how reps handle competitors.

## Status

The first epic is a Chrome extension for Google Meet: everything runs in the browser, no desktop app and no own server yet.

| # | Feature | Status |
|---|---|---|
| 1 | Hint window and hiding during screen share | Done, accepted on a real call |
| 2 | Real-time call transcription (AssemblyAI) | Built, awaiting acceptance on a call |
| 3 | Moment recognition: competitor and topic in the prospect's speech | Built, awaiting acceptance on a call |
| 4 | Hotkeys | Planned |
| 5 | Presentation mode: show the assistant to clients and trainees | Built, awaiting acceptance on a call |

Acceptance targets for the epic: zero hint leaks into a screen share, a card within 2 seconds after the prospect's words, the right card in 9 of 10 test phrases, no more than one false hint per 30-minute call.

## Roadmap

| Area | What it does |
|---|---|
| Battlecard base | AI agent that finds competitors, researches public sources, and builds and updates cards by the standard |
| Server and accounts | Companies, users, roles, data isolation, usage limits and billing |
| Desktop app | Zoom and other desktop call apps, reliable hint hiding with any screen sharing |
| Messaging | Hints in email and messengers |
| Prep and training | Refresh arguments before a call, regular practice for new reps |
| Call analytics | Where competitors came up and how the rep answered |
| Integrations | Calendar and CRM: auto-start the assistant, prepare for a call |

Full backlog: [docs/backlog.md](docs/backlog.md).

## How it's built

The project is developed by a product owner who is not a programmer, together with AI coding agents (Claude Code in the bb agentic IDE). The process is documented and repeatable:

1. **PRD**: what and why, written by the owner with AI, with an explicit Definition of Done.
2. **Technical design**: how it works, written by a strong model before any code, ending in small tasks with automated checks.
3. **Code**: one task at a time, each with tests.
4. **Code review**: every task is reviewed in a fresh session by a model at least as strong as the author.
5. **Acceptance**: on real test calls, against the Definition of Done.

Decisions are logged in [docs/decisions/](docs/decisions/), experiments in [docs/experiments/](docs/experiments/). The rules for AI agents are in [.bb/AGENTS.md](.bb/AGENTS.md).

## Tech stack

- Chrome extension, Manifest V3, plain JavaScript, no npm dependencies and no build step.
- Offscreen document for audio capture: tab audio (prospect) and microphone (rep) as two separate tracks.
- AssemblyAI streaming speech-to-text.
- Rule-based moment recognition with competitor aliases and topic dictionaries, tested on a set of 100 phrases.
- Tests: unit tests in Node, end-to-end and privacy tests in Chrome for Testing.

## Repository map

| Path | Contents |
|---|---|
| [apps/chrome-extension/](apps/chrome-extension/) | The Chrome extension: code, tests, install guide |
| [agents/](agents/) | Agent skills for the future SaaS (e.g. `saas-pricing-analyzer`). For now they live here as skills; later they become agents inside the SaaS |
| [acquisition/](acquisition/) | Customer acquisition: landing page ideas and backlog |
| [docs/product-context.md](docs/product-context.md) | Product vision, users, principles, glossary |
| [docs/battlecard-standard.md](docs/battlecard-standard.md) | Battlecard standard: company brief, competitor document, short cards |
| [docs/prd/](docs/prd/) | Epics and PRDs, with a status registry |
| [docs/design/](docs/design/) | Architecture and technical designs |
| [docs/decisions/](docs/decisions/) | Decision log |
| [docs/experiments/](docs/experiments/) | Technical experiments and acceptance call logs |

Project documentation is in Russian. Code, comments, and battlecard texts are in English.

## Running the tests

From `apps/chrome-extension/`:

```sh
npm test                # unit tests in Node
npm run setup:chrome    # download Chrome for Testing (once)
npm run test:e2e        # end-to-end tests in a real Chrome
npm run test:privacy    # privacy checks only
```

Installing the extension for a pilot user: [apps/chrome-extension/INSTALL.md](apps/chrome-extension/INSTALL.md).
