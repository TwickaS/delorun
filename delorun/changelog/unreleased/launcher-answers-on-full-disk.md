---
area: Install and update
section: Fixed
---

- On a full disk, a used-up quota or a read-only file system, `delorun status`, `delorun logs` and `delorun stop` work again. The launcher answers them without starting the program, so you can see what runs and stop it before freeing space. Before, they stopped with "no room left", like every other command.
