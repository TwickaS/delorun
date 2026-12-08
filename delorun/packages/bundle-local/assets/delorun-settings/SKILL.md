---
name: delorun-settings
description: Change Delorun's own settings when the person asks in plain words, such as adding a model provider, a model, or changing a plugin's setting. Load before touching the profile's cordis.patch.yml or any setting of the running Delorun.
---

# Changing Delorun's settings

The person asked you to change how this Delorun is set up: add a model provider, add a model to one, change a plugin's setting. Use the `delorun_settings` tool for it. It is the one route that asks the person once, saves the way back first, checks the change and loads it. Do not edit `cordis.patch.yml` with the file tools or the shell: a hand edit loads with no check, and a broken provider setting stops every model of that row until it is fixed.

## The steps

1. **Find the row.** `delorun_settings` with `action: "rows"` lists the rows. Model providers other than DeepSeek are routes of the `llm-pi-ai` row; DeepSeek is `llm-deepseek`; the model new chats start on is `agent-default-model`.
2. **Read it.** `action: "read"` with the `row` gives its settings now (secret values left out), what the bundles give it, and the JSON Schema a change must meet. Read before you change anything: a change replaces a top-level field's whole value.
3. **Propose, in one short message.** Say in plain words what you will change and show the new part (for a provider: its route name, base URL, protocol, the key's variable and the models). Do not ask "shall I?" in the chat: the tool's approval card is the one question, and the person's request is already the go-ahead to show it.
4. **Change it.** `action: "change"` with the `row`, `set` holding each top-level field you change with its whole new value (for `llm-pi-ai`, the whole `providers` map: the routes it has now plus the new one), and a one-sentence `reason`. The tool then:
   - checks the change against the row's schema, and refuses an invalid one before anyone is asked;
   - asks the person once, under full access too;
   - saves the current setup as a version ("Before the agent changed <row>");
   - writes `cordis.patch.yml`, loads the row, and puts the file back if the row does not load.
5. **Report.** Say what changed, that it is loaded, and the way back the result names (`savedVersion`). If a key is still missing, say which variable to set and where (Settings → Agent → Models in the studio, or `delorun setup key` in a terminal).

## A model provider

A route of `llm-pi-ai`'s `providers` map, keyed by its name:

```yaml
example:
  displayName: Example
  api: openai-completions          # the protocol the endpoint speaks
  baseURL: https://api.example.com/v1
  apiKeyEnv: EXAMPLE_API_KEY       # the variable that holds the key, never the key
  models:
    - id: example-large
      name: Example Large
      contextWindow: 131072
      maxTokens: 32768
      input: [text]
      reasoningEfforts:            # offered levels and their wire spellings; omit to inherit, false for none
        low: low
        high: high
```

Map a reference setup the person gives you (such as one written for another tool) onto these fields; the schema from `read` names the rest. Never write a key or token into a setting, even when the person pastes one: name the variable, and tell them where to put the key.

## When the change does not happen

- **The person declined:** the result says so. Stop, say what was not changed, and ask what they want instead. Do not try another way to make the same change.
- **Not valid, or did not load:** the result gives the reason and nothing changed. Fix the setting and call `change` again; that asks again.
- **No one could be asked:** there is no way to ask the person from this run. Tell them what you would change and stop.

## Going back

`action: "versions"` lists the saved versions; `action: "go_back"` with a `version` switches to it after asking once, and saves the setup as it was first, so going back can be undone too. The person can do the same in the studio, Settings → Setup versions, or with `delorun recover restore <version>`.

## The shell

Under full access your shell commands are not checked by any consent: they can change these files without asking. Do not use the shell to change Delorun's settings.
