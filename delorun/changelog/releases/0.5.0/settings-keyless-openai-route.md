---
area: Studio
section: Fixed
---

- A model API added in Settings → Models with the key left blank, such as Ollama or LM Studio on this computer or on another computer in your network, now answers: on an OpenAI-compatible protocol the route carries a placeholder `Authorization: Bearer local` header, which a local server ignores and a service that needs a key answers with its own refusal. The placeholder is a fixed value, not a secret, and a key you store later replaces it.
