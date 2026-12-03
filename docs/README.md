# Obsy documentation

This folder contains the full documentation of Obsy.
Read it to understand what Obsy does, why it exists, and how it works inside.

## What is Obsy?

Obsy is a small monitoring tool for one server (a VPS).
It watches the server, the Docker containers on it, and the web services in these containers.
It shows the data on a dashboard, keeps a history, and sends alerts to Telegram.

```mermaid
flowchart LR
    VPS["VPS host<br/>CPU, RAM, disk, network"] --> Obsy
    Docker["Docker containers<br/>state, CPU, memory, logs"] --> Obsy
    Checks["HTTP and TCP endpoints"] --> Obsy
    Obsy --> Dashboard["Dashboard<br/>(browser over Tailscale)"]
    Obsy --> Telegram["Telegram messages"]
    Obsy --> Webhook["Signed webhook<br/>(optional, for AI triage)"]
```

## How this documentation is organized

The documentation has two parts.
Each part has its own reader.

| Part | Folder | Reader | Questions it answers |
| --- | --- | --- | --- |
| Business | [`business/`](business/) | Owner, operator, product person, new team member | What does Obsy do? Why? What can a user do with it? |
| Technical | [`technical/`](technical/) | Developer, reviewer, maintainer | How does Obsy do it? Which module does what? Which rules does the code follow? |

There is also a [glossary](glossary.md). It defines every term that this documentation uses.

## Reading paths

Use one of these paths. Each path starts with the most important document.

### Path 1: "I want the whole picture" (about 1 hour)

1. [Business: product overview](business/01-product-overview.md)
2. [Business: features](business/02-features.md)
3. [Technical: architecture](technical/01-architecture.md)
4. [Technical: data flow](technical/02-data-flow.md)
5. Then read the other documents in the order of the table of contents below.

### Path 2: "I use Obsy, I do not change the code"

1. [Product overview](business/01-product-overview.md)
2. [Features](business/02-features.md)
3. [User journeys](business/03-user-journeys.md)
4. [Alerting rules in plain words](business/04-alerting.md)
5. [Access and security](business/05-access-and-security.md)
6. [Deployment and operations](technical/11-deployment-and-operations.md)

### Path 3: "I must change the code"

1. [Architecture](technical/01-architecture.md)
2. [Data flow](technical/02-data-flow.md)
3. The document about the module that you change (see the table of contents).
4. [Development and testing](technical/12-development-and-testing.md)

## Table of contents

### Business

| # | Document | Content |
| --- | --- | --- |
| 1 | [Product overview](business/01-product-overview.md) | The problem, the users, the goals, the limits of Obsy |
| 2 | [Features](business/02-features.md) | All features, page by page |
| 3 | [User journeys](business/03-user-journeys.md) | Step-by-step scenarios: install, add a service, receive an alert, investigate |
| 4 | [Alerting](business/04-alerting.md) | The default alert rules and how an alert lives, in plain words |
| 5 | [Access and security](business/05-access-and-security.md) | Who can see and who can change what |

### Technical

| # | Document | Content |
| --- | --- | --- |
| 1 | [Architecture](technical/01-architecture.md) | Components, runtime model, folders of the code |
| 2 | [Data flow](technical/02-data-flow.md) | How data moves from the host to the screen and to Telegram |
| 3 | [Configuration](technical/03-configuration.md) | The config folder, `services.json`, `alerts.json`, secrets, migration |
| 4 | [Collector](technical/04-collector.md) | The background jobs that gather metrics and run checks |
| 5 | [Storage](technical/05-storage.md) | The SQLite database, its tables, roll-ups and retention |
| 6 | [Alert engine](technical/06-alert-engine.md) | Rules, metrics, the state machine, the queue, the notifiers |
| 7 | [Logs](technical/07-logs.md) | Log reads, live tail, log metrics |
| 8 | [Service management](technical/08-service-management.md) | Edits of `services.json` from the UI, Docker discovery, network reachability |
| 9 | [HTTP API reference](technical/09-api-reference.md) | Every endpoint, its guard and its parameters |
| 10 | [Frontend](technical/10-frontend.md) | Pages, polling, charts |
| 11 | [Deployment and operations](technical/11-deployment-and-operations.md) | Docker image, Compose, Tailscale, environment variables, troubleshooting |
| 12 | [Development and testing](technical/12-development-and-testing.md) | Local setup, tests, CI, coding rules |

### Other documents

| Document | Content |
| --- | --- |
| [AI monitoring hooks](ai-monitoring.md) | How to connect an AI agent: webhook payload, signature check, read API, AI events |
| [Monitoring v2 plan](plans/monitoring-v2.md) | The original design plan of version 2 and the decisions that the owner confirmed |
| [Glossary](glossary.md) | Definitions of terms |

## Writing style

This documentation uses a simplified technical English, based on ASD-STE100.
The rules are:

- One sentence gives one idea.
- Sentences are short (20 words or fewer for instructions, 25 words or fewer for descriptions).
- Instructions use the imperative ("Open the Settings page").
- The text uses the active voice ("The collector writes the row"), not the passive voice.
- One term always has one meaning. The [glossary](glossary.md) gives the meaning.
- Code names (files, functions, fields) are in `code format`. They are not translated.

## Source of truth

The code is the source of truth.
If this documentation and the code do not agree, the code is correct.
Each technical document gives the source files for its subject, so that you can examine them.
