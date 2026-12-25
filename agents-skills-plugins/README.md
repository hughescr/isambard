# Isambard Agents and Skills

This directory contains agent definitions and skill definitions for Isambard's Claude Agent SDK integration. Isambard loads no Claude Code plugins.

## Directory Structure

```
agents-skills-plugins/
  agents/           ← Agent definitions (.md files)
  skills/           ← Skill definitions (directories with SKILL.md)
  README.md
```

## How It Works

At startup, Isambard copies `agents/` and `skills/` to `scratch/.claude/` so the Claude Agent SDK can discover them via filesystem-based discovery (`settingSources: ['project']`).
### Agents

Agent definitions are Markdown files with YAML frontmatter. Place them in `agents/`:

```
agents/
  memory-archivist.md
  memory-curator.md
```

These are available to the main agent and its sub-agents via the `Task` tool.

### Skills

Skill definitions are directories containing a `SKILL.md` file. Place them in `skills/`:

```
skills/
  memory-reflection/
    SKILL.md
```

Skills are invokable via the `Skill` tool.

## Adding New Components

### Adding an Agent

1. Create a new `.md` file in `agents/`
2. Include YAML frontmatter with `name`, `description`, `model`, and `tools`
3. Restart Isambard (agents are copied at startup)

### Adding a Skill

1. Create a new directory in `skills/`
2. Add a `SKILL.md` file with YAML frontmatter (`name`, `version`, `description`)
3. Restart Isambard (skills are copied at startup)
