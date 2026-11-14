---
name: App Storage project discovery
description: Why bucket-scoped Google Storage calls must not depend on automatic project discovery in this environment.
---

For bucket-scoped Google Storage operations through Replit's storage sidecar, supply a nonempty project ID rather than relying on automatic project discovery.

**Why:** The storage template's empty project ID triggered an automatic discovery failure with the installed Google SDK, even though signed uploads worked. The sidecar provides storage credentials but not the project discovery expected by that SDK.

**How to apply:** When adding or upgrading App Storage clients, verify metadata, download and copy operations as well as signed uploads. Bucket-scoped calls address the bucket directly; an explicit placeholder project ID avoids the unsupported discovery step.
