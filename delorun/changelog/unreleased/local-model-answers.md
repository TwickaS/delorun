---
area: Studio
section: Fixed
---

- A model server that needs no key, such as Ollama or LM Studio on this computer or another one in your network, now answers chats, whether you added it in the first-run guide or in Settings → Models with the key left blank. Before, every turn failed, for example with "No API key for provider". On an OpenAI-compatible protocol the route sends a fixed placeholder, `Authorization: Bearer local`, which a local server ignores and a service that needs a key refuses on its own terms; it is not a secret, and a key you store later replaces it.
