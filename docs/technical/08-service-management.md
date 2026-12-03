# Service management

This document describes how the UI changes `services.json`, how Obsy discovers containers, and how it finds a URL that it can reach.

Source files: `lib/services/*`, `lib/docker-discovery.ts`, `lib/docker-network.ts`, `app/api/services/**`, `app/(dashboard)/services/**`.

## 1. The write path

Every change to `services.json` from the API follows the same path.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant H as guardedWrite() — http.ts
    participant G as checkWriteAccess()
    participant L as withServicesLock()
    participant F as ConfigFile
    participant M as mutation (pure)
    B->>H: POST/PUT/DELETE + x-obsy-action: services-write + If-Match: ‹version›
    H->>G: header, no bearer, owner login
    G-->>H: ok (or 400 / 403)
    H->>H: read JSON body (400 if not an object)
    H->>L: saveMutation(mutate, baseVersion)
    L->>F: get() current config
    L->>F: status().lastError?
    alt file on disk is invalid
        L-->>H: ConfigFileInvalidError → 409 {code: invalid_file}
    else version ≠ baseVersion
        L-->>H: VersionConflictError → 409 {version}
    else
        L->>M: mutate(clone of current)
        M-->>L: next config (or MutationError)
        L->>F: save(next): validate, backup, atomic write
        F-->>L: saved (or ConfigValidationError)
        L-->>H: { config, version }
        H->>H: after(): e.g. rename references in alerts.json
        H-->>B: 200 { ...picked fields, version }
    end
```

### 1.1 Versions and conflicts

The version of the config is `sha256(JSON.stringify(config))`, first 16 hex characters (`configVersion()`).

- It depends only on the content. A re-read of the same file gives the same version.
- It changes after a UI save and after a hand edit.
- The client sends the version that it loaded: `If-Match` header (weak `W/` and quotes are accepted), or `baseVersion` in the body or the query.
- No version: the save is not checked (last write wins).

A file timestamp was not used, because a simple re-read changes it and would give false conflicts.

### 1.2 Error mapping

`errorResponse()` matches errors by `name`, not by `instanceof`. (Next.js can bundle a module into several chunks, and each chunk has its own copy of a class.)

| Error | HTTP | Body |
| --- | --- | --- |
| `VersionConflictError` | 409 | `{ error, version }` (the current version) |
| `ConfigFileInvalidError` | 409 | `{ error, code: "invalid_file" }` |
| `ConfigValidationError` | 422 | `{ errors: [...] }` (path-style messages) |
| `MutationError` kind `not_found` | 404 | `{ error, errors }` |
| `MutationError` kind `invalid` | 422 | `{ errors }` |
| anything else | 500 | `{ error: "Internal error" }` (details in the server log) |

### 1.3 The lock

`withServicesLock()` is a per-process async mutex on `globalThis`. Callbacks run one at a time, in call order. A failure does not block the next callback.
Together with `ConfigFile.save()` (also serialized), this makes read-modify-write safe inside one process.

## 2. Mutations (`mutations.ts`)

All mutations are pure. They clone their input (the stored config is deep-frozen), and return a new config. They throw `MutationError` for request-level problems (for example an unknown id or a duplicate id). They do not validate the full config. Validation happens in `save()`.

| Function | Effect |
| --- | --- |
| `addService(config, service)` | Adds a service. Without `id`, makes one from the name (`slugify` + `uniqueId`). |
| `updateService(config, id, patch, { newId })` | Merges `patch`. `null` removes an optional field. `newId` renames the service. |
| `removeService(config, id)` | Removes the service. |
| `reorderServices(config, ids)` | Sets the order. `ids` must contain each service id exactly one time. |
| `addCheck`, `updateCheck`, `removeCheck` | Edit one check of one service. |
| `addContainer`, `removeContainer`, `setContainerRole` | Edit one container of one service. |

`slugify("Expense Tracker!")` gives `expense-tracker`. `uniqueId("web", taken)` gives `web`, `web-2`, `web-3`, and so on, within 63 characters.

### 2.1 Rename of a service

A rename changes the service id. `alerts.json` can refer to the old id in overrides, custom rules and mutes.
The `PUT /api/services/[id]` route runs `renameServiceReferences()` after the save, so these references move to the new id.
The answer contains `alertsUpdated` (the number of changed references).

### 2.2 Dry run

`POST /api/services/validate` applies the same mutation to the current config and validates it, but does not save.
The forms call it while the user types, to show errors next to the fields.

## 3. Docker discovery (`docker-discovery.ts`)

`GET /api/services/discover` lists running containers that no service monitors yet.

```mermaid
flowchart TB
    A["docker ps --no-trunc --format {{json .}}"] --> B["docker inspect ‹all running ids›"]
    B --> C["cache 10 s (globalThis)"]
    C --> D["remove monitored containers<br/>remove Obsy itself"]
    D --> E["group by Compose project label<br/>(com.docker.compose.project), else one group per container"]
    E --> F["per group: suggest()"]
    F --> G["role: worker if 'name + Compose service'<br/>matches /worker|queue|job/i, else web"]
    F --> H["each published port, web containers first<br/>→ reachPort(), first one not unreachable wins"]
    H -->|found| I["http check, healthSource: http"]
    H -->|none| J{"Docker HEALTHCHECK?"}
    J -->|yes| K["healthSource: docker<br/>(+ hint if a port is published)"]
    J -->|no| L["healthSource: none<br/>(+ hint if a port is published)"]
```

Each candidate contains: container name, image, Compose project and service, ports, whether it has a Docker healthcheck, the health source, an optional hint, and a complete suggested `Service`.
All containers of one Compose project get the same suggested service.
Discovery only reads. It never changes Docker.

## 4. Network reachability (`docker-network.ts`)

Obsy runs in a container. A check URL must work **from inside that container**.
This is not always the same address that a person uses on the host.

The problem: a port published as `127.0.0.1:3000:3000` is on the host loopback. From inside a container, `host.docker.internal` is the bridge gateway, not the host loopback. So `http://host.docker.internal:3000` does not work.

`reachPort(self, target, containerPort)` selects the best address:

```mermaid
flowchart TB
    S{"Obsy runs in a container and<br/>shares a user-defined network<br/>with the target?"} -->|yes| N["network: http://‹target DNS name›:‹container port›"]
    S -->|no| P{"port published on all interfaces<br/>(0.0.0.0 / ::)?"}
    P -->|yes, Obsy on host| LB1["loopback: 127.0.0.1:‹host port›"]
    P -->|yes, Obsy in container| HG["host-gateway: host.docker.internal:‹host port›"]
    P -->|no| SP{"published on a specific<br/>non-loopback address?"}
    SP -->|yes| HG2["host-gateway: ‹that address›:‹host port›"]
    SP -->|no| LO{"published on loopback only?"}
    LO -->|yes, Obsy on host| LB2["loopback: 127.0.0.1:‹host port›"]
    LO -->|yes, Obsy in container| UR["unreachable: 'published only on the host's loopback…'"]
    LO -->|not published, Obsy on host| UR3["unreachable: 'not published on the host'"]
    LO -->|not published, Obsy in container| UR2["unreachable: 'not published and no shared network'"]
```

How Obsy finds itself (`selfNetworks`):

1. `OBSY_CONTAINER_NAME`, else a host name that looks like a container id, else the presence of `/.dockerenv`.
2. It finds its own row in `docker inspect`. Network mode `host` means "Obsy runs on the host".
3. It lists its user-defined networks (not `bridge`, `host`, `none`).

If Obsy does not find its own row, the result depends on step 1. With a hint or `/.dockerenv`, the result is `unknown`: `reachPort()` also returns `unknown`, and discovery uses `host.docker.internal:‹host port›` as a best guess. The user can correct the URL in the form. With no hint and no `/.dockerenv`, the result is `host`.

"Reachable" is a decision that `reachPort()` makes from Docker data. Obsy does not send a request to test it.

The same logic rewrites v1 `healthUrl` values during the [migration](03-configuration.md#4-v1-migration).

**To make a loopback-only port reachable:** connect Obsy to the application's Docker network (for example with `networks:` in Compose). Then the network address works.

## 5. The UI forms

| File | Purpose |
| --- | --- |
| `app/(dashboard)/services/form-model.ts` | Pure model of the service form: from a `Service` to form fields and back, defaults, field-level errors. Tested in `form-model.test.ts`. |
| `app/(dashboard)/services/service-form.tsx` | The shared form (name, id, accent, port, containers, checks, flags). |
| `app/(dashboard)/services/api.ts` | Client calls with `x-obsy-action: services-write` and `If-Match`. |
| `new/new-service.tsx` | Discovery list plus the form. |
| `[id]/edit/service-editor.tsx` | Loads the service and its version, then the form. On 409 it offers a reload. |
