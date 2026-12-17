# software-factory

A local software factory: a daemon syncs ClickUp cards, groups them into works, and runs Claude through Planning → Development → Testing → Delivery; a TUI attaches to it. See [Features and screenshots](docs/FEATURES.md) for what the current build does.

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

This project was created using `bun init` in bun v1.3.14. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.
