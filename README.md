# TurtleTicketHelper

TurtleTicketHelper is a Discord bot that works together with Ticket Tool.  
It automatically renames ticket channels, handles join clan applications, and fetches Clash of Clans player data for staff review.

## Features

- Renames newly created tickets based on ticket type and user name
- Renames closed tickets and deletes them automatically after a delay
- Sends a join clan application prompt inside join clan tickets
- Opens a modal for player application data
- Fetches Clash of Clans player information through the Clash of Clans API
- Lets staff recommend clans directly inside the ticket
- Mirrors the private web-admin War Follow Up queue in Discord
- Supports staff review, watch periods, hero-down decisions, prepared/direct DMs, recovery tracking, notes, assignments, closes, reopen, and reversible permanent ignores
- Provides independently opt-in attack reminders, staff alerts, regular-war summaries, CWL all-clear updates, final CWL missed-attack reports, and Discord-link gap reports

## Requirements

Before setting up the bot, make sure you have:

- A Discord bot application
- A Discord bot token
- Ticket Tool installed on your Discord server
- A Clash of Clans API key
- Two Discord categories:
  - One for open tickets
  - One for closed tickets

## Environment Variables

Create a `.env` file in the project root:

```env
DISCORD_TOKEN=your_discord_bot_token_here
DISCORD_CLIENT_ID=your_discord_application_client_id_here
DISCORD_GUILD_ID=your_discord_server_id_here
DISCORD_REGISTER_GLOBAL_COMMANDS_ON_STARTUP=false
OPEN_TICKET_CATEGORY_ID=your_open_ticket_category_id_here
CLOSED_TICKET_CATEGORY_ID=your_closed_ticket_category_id_here
TICKET_TOOL_BOT_ID=your_ticket_tool_bot_id_here
CLASHPERK_BOT_ID=your_clashperk_bot_id_here
COC_API_TOKEN=your_clash_of_clans_api_key_here
ROSTER_BACKEND_URL=https://script.google.com/macros/s/your-deployment-id/exec
ROSTER_BOT_SECRET=your_shared_discord_backend_secret
```

`DISCORD_BOT_TOKEN` and `CLASH_OF_CLANS_API_KEY` are still accepted as compatibility aliases, but `DISCORD_TOKEN` and `COC_API_TOKEN` are the preferred names.

## Discord Setup

### 1. Create ticket categories

Create these two categories in your Discord server:

- `Open Tickets`
- `Closed Tickets`

Copy both category IDs and add them to your `.env` file:

- `OPEN_TICKET_CATEGORY_ID`
- `CLOSED_TICKET_CATEGORY_ID`

To copy IDs, enable **Developer Mode** in Discord, then right-click the category and choose **Copy ID**.

### 2. Get the Ticket Tool bot ID

Copy the Ticket Tool bot ID and add it to:

- `TICKET_TOOL_BOT_ID`

This ensures TurtleTicketHelper only reacts to Ticket Tool ticket messages.

### 3. Get the ClashPerk bot ID

Copy the ClashPerk bot ID and add it to:

- `CLASHPERK_BOT_ID`

This allows TurtleTicketHelper to detect ClashPerk link creation and deletion messages and sync unambiguous changes to the roster backend automatically.

### 4. Configure Ticket Tool

Open the Ticket Tool dashboard and configure your ticket system.

#### Select categories

In the Ticket Tool dashboard:

1. Open your ticket settings
2. Select both categories:
   - Open ticket category
   - Closed ticket category

#### Create panels

Go back to **Panel Config** and create 2 panels:

- `Join Clan`
- `Other Reasons`

Attach both panels to your ticket setup.

## Discord Bot Setup

### 1. Bot token

Open the [Discord Developer Portal](https://discord.com/developers/applications), select your application, go to **Bot**, and copy your bot token.

Add it to:

- `DISCORD_TOKEN`

### 2. Enable intents

In the **Bot** section of the Discord Developer Portal, enable these privileged intents:

- **Server Members Intent**
- **Message Content Intent**

These intents are required so the bot can detect ticket users and ticket message content correctly.

### 3. Required bot permissions

Invite the bot with the `bot` and `applications.commands` OAuth scopes, and these permissions:

- View Channels
- Manage Channels
- Manage Roles
- Send Messages
- Read Message History

Recommended additional permissions:

- Embed Links
- Attach Files
- Use External Emojis

The important part is that the bot can read ticket channels, rename channels, and send messages inside them.
Manage Roles is required if you use the join clan application role assignment flow.

## War Follow Up

War Follow Up uses the same private cases and rules as the roster web-admin panel. Moderation evidence comes from the existing Cloudflare bot-data snapshot. Attack reminders use a bounded, authenticated Apps Script read of the exact live war before delivery; this does not refresh rosters or write public data.

The moderation inbox separates player replies, ready in-game tasks, and exceptions. A regular-war attendance check-in requires misses in at least two of the last six eligible wars within 14 days. The configured missed-attack threshold and attendance credit also apply. Coaching uses two independent samples of at least six comparable attacks. A CWL check-in requires at least two missed rounds or at least four comparable attacks with a sustained weak pattern in the same season. CWL outreach requires a verified upcoming opportunity. Players can reply privately and receive a moderator's own response.

Choose **Automatic DM coverage** in the web console under **War Follow Up → Rules**. Choose quiet monitoring, one clan, or all eligible clans. The configured hero-down clan is excluded. Outreach requires the server's DM opt-ins and a private staff channel. Under all-clan coverage, the private inbox can handle replies when an eligible clan has no accepting moderator and another staff member is accepting cases. One-war lineup tasks use a separate switch. Coverage changes start outreach from newly qualifying results.

Tasks require current membership and live timing checks. CWL sign-up and the season-wide league group protect players even between rounds or when they play regular wars in another clan. Confirm any outside-family commitments in game before acting. Clan changes require an agreed recovery plan or a separate leader decision. Use a war exception to record known leave, opt-outs, or lineup mistakes. The API lineup alone cannot establish the player's earlier availability. [Supercell's CWL rules](https://support.supercell.com/clash-of-clans/en/articles/about-cwl-3.html) · [Supercell's regular-war participation rules](https://support.supercell.com/clash-of-clans/en/articles/participating-in-a-clan-war.html)

Run `/war-follow-up setup` as staff and select a dedicated staff channel. The dashboard is enabled by that explicit setup, while every notification category remains off until its own boolean option is enabled. Running setup again changes only the options supplied; it does not reset the others.

Available staff entry points:

- `/war-follow-up panel` opens the private queue.
- `/war-follow-up case` opens or manually adds a player.
- `/war-follow-up rules` edits the shared regular-war, CWL, and workflow rules.
- `/war-follow-up ignored` restores permanently ignored accounts.
- `/war-follow-up status` shows Discord-specific opt-ins.
- `/war-follow-up sync-now` performs one bounded dashboard/notification pass.

Notification delivery keys and Discord-only settings are stored atomically in `data/war-followup-state.json`. The file is ignored by Git and must be retained with other VPS runtime data. The scheduler runs every five minutes, coalesces public reads, caches the private state for ten minutes, baselines existing cases on first observation, and never replays summaries from before a category was enabled.

Attack reminders have two windows: a first reminder after a war observation made between four and two hours before the end, and a final reminder within the last two hours. Known wars can recover the final reminder even when publication or workspace loading is delayed. Only current participants with verified attacks remaining are included; CWL allows one attack, and regular wars use the API allowance. Incomplete, mismatched, expired, or unavailable verification suppresses delivery. Verification is shared for at most 30 seconds within one tick, with at most four live reads per guild and three failed attempts per observation/window. Each Discord user gets at most one reminder per exact war/window across duplicate rosters and restarts. A late final reminder consumes both windows. Closed DMs use the configured separate fallback channel; ambiguous send failures retain their delivery claim to prevent a duplicate.

Reminder claims are shared across guilds in a separate ledger, retained until 24 hours after the war ends, and protected from ordinary notification-history pruning. The ledger migrates existing claims automatically and suppresses delivery if its capacity is reached. Discord also receives an enforced deterministic nonce, protecting against retries inside the client. Attack counts may only increase within an exact war: conflicting allowances or decreasing/missing previously observed player counts suppress delivery. A war observed as ended cannot become active again, and reminders require an explicit tracking mode and connected clan. Old two-hour and thirty-minute reminders both count as deliveries in the new final window.

## Clash of Clans API Setup

Create a Clash of Clans API key and add it to:

- `COC_API_TOKEN`

This key is used to fetch player data for the join clan application flow.

## Installation

Clone the repository and install dependencies:

```bash
git clone <your-repository-url>
cd TurtleTicketHelper
npm install
```

## Run the Bot

Start the bot with:

```bash
npm start
```

If everything is configured correctly, the bot should log in and begin reacting to Ticket Tool ticket events.
The bot does not deploy slash commands during normal startup by default.

Validate local configuration without logging into Discord:

```bash
npm run check:config
```

Deploy slash commands explicitly when command definitions change.
Guild deployment is the default and is recommended for local/dev testing because Discord updates guild commands quickly:

```bash
npm run deploy:commands
```

Equivalent explicit guild command:

```bash
npm run deploy:commands:guild
```

Deploy global slash commands for production only when you intentionally want to update the bot application's global command set:

```bash
npm run deploy:commands:global
```

You can also choose the target with the deploy script directly:

```bash
node deploy-commands.js --guild
node deploy-commands.js --global
```

The deployment script replaces the selected scope and clears the other scope. This prevents Discord from displaying every command twice when the same application previously had both guild and global registrations.

Startup command deployment is intentionally off. If you need the old behavior for a controlled environment, set:

```env
DISCORD_REGISTER_GLOBAL_COMMANDS_ON_STARTUP=true
```

Leave this unset or `false` for normal local/dev/prod bot startup.

## Setup Checklist

- Discord bot token added to `.env` as `DISCORD_TOKEN`
- Discord client/application ID added to `.env` as `DISCORD_CLIENT_ID`
- Discord server ID added to `.env` as `DISCORD_GUILD_ID`
- Slash commands deployed explicitly with `npm run deploy:commands` for guild/dev or `npm run deploy:commands:global` for production global commands
- Open ticket category ID added to `.env`
- Closed ticket category ID added to `.env`
- Ticket Tool bot ID added to `.env`
- ClashPerk bot ID added to `.env`
- Clash of Clans API key added to `.env` as `COC_API_TOKEN`
- Roster Apps Script URL and shared bot secret configured for War Follow Up and roster features
- Server Members Intent enabled
- Message Content Intent enabled
- Ticket Tool configured with both categories
- Two panels created:
  - `Join Clan`
  - `Other Reasons`
- Bot invited with the required permissions

## Configuration

After setting up the `.env` file, you can change additional bot settings in `src/config/appConfig.js`.

This includes:

- staff role IDs
- join clan texts and embed settings
- clan recommendation names, links, and explanations
- ticket rename and ticket create settings

## Project Hygiene

The repository `.gitignore` excludes local secrets and generated files, including:

```gitignore
.env
env
node_modules/
*.zip
```

Do not commit real bot tokens, API keys, generated archives, or installed dependencies.
