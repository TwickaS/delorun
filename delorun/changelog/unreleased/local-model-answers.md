---
area: Setup
section: Fixed
---

- A model server that needs no key, such as Ollama or LM Studio on this computer or another one in your network, now works, whether you add it in the first-run guide or in Settings → Models with the key left blank. Before, every turn failed, for example with "No API key for provider", the first-run guide's Ready step said "key found, not checked", and the chat page still asked for a model key. Now the Ready step tests the server at its own address and names it as working. On an OpenAI-compatible protocol Delorun sends a fixed placeholder, `Authorization: Bearer local`, which a local server ignores and a service that needs a key refuses on its own terms; it is not a secret, and a key you store later replaces it.
