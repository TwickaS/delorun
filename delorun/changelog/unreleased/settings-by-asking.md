---
area: Plugins
section: Added
---

- Ask a chat in plain words to add a model provider, or to change another plugin's setting, and it does so with one question to you, under full access too. Before the change it saves your setup as a version named "Before the agent changed …", so you can go back from Settings → Setup versions or by asking the chat. The change is checked against the plugin's settings and put back if it does not load, and the chat never reads or writes a secret value. When a setting already holds a secret stored in your profile, such as a provider's key written inline, the chat says where it is and that moving it to an environment variable in Settings lets the change go ahead.
