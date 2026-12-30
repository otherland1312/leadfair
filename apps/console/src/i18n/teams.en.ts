// @relation(US-261, US-248-AC4, US-248-AC5, US-248-AC6, scope=range_start)
// Namespace "teams" (Teams channel cards and Teams addresses). Key prefix: teams.
// Add keys here and in teams.de.ts only.
export const teamsEn = {
  "teams.nav": "Microsoft Teams",
  "teams.title": "Teams channels",
  "teams.sub":
    "Booth news as cards in your Teams channel: top leads, help requests, hand-overs, key-account arrivals and an evening summary. Cards show the company, rating and first names, and link into leadfair; never visitor contact data.",
  "teams.brokenBanner":
    "{n, plural, one {# Teams channel is paused. No cards reach it until it is fixed; the reason and the fix are shown below.} other {# Teams channels are paused. No cards reach them until they are fixed; the reasons and the fixes are shown below.}}",
  "teams.pausedNotice":
    "{n, plural, one {# Teams channel is paused: no cards reach Teams until it is fixed.} other {# Teams channels are paused: no cards reach Teams until they are fixed.}}",
  "teams.pausedNotice.open": "Fix in Microsoft Teams settings",
  "teams.list": "Your channels",
  "teams.empty": "No Teams channel yet. Add one below; the guide shows the steps in Teams.",
  "teams.status.working": "Delivered to Microsoft",
  "teams.status.broken": "Paused",
  "teams.scopeOf": "{scope} · URL …{tail}",
  "teams.scope.workspace": "Whole workspace (all events)",
  "teams.lastPost": "Accepted by the flow {at}",
  "teams.noPostYet": "No card yet",
  "teams.cardsFor": "Cards: {list}",
  "teams.digestAt": "summary at {time}",
  "teams.queued": "{n, plural, one {# card waiting} other {# cards waiting}}",
  "teams.type.top_lead": "Top leads",
  "teams.type.help": "Need help",
  "teams.type.handover": "Hand-overs",
  "teams.type.key_account": "Key-account arrivals",
  "teams.type.digest": "Evening summary",
  "teams.why.denied": "The flow refused the card: it is turned off, or the person who created it left or lost access.",
  "teams.why.gone": "The flow no longer exists: it was deleted in Teams.",
  "teams.why.failures": "The last cards failed several times in a row.",
  "teams.why.rate": "Teams asked us to slow down; the card follows in a moment.",
  "teams.why.refused":
    'The flow did not accept the card. Check that the flow uses the template "Post to a channel when a webhook request is received".',
  "teams.why.unreachable": "The flow could not be reached (no answer or a server error at Microsoft).",
  "teams.why.unknown": "The flow could not be reached.",
  "teams.fix.gone": 'Fix: create the flow again (see the guide), then use "Replace URL" and paste the new URL.',
  "teams.fix.denied":
    'Fix: open the flow in Teams (Workflows) and turn it on; then "Send test card". If the person who created it has left, ask your Microsoft 365 admin to give the flow a new owner (Power Platform admin center), or create it again with a service account and use "Replace URL".',
  "teams.fix.failures":
    'Fix: open the flow in Teams (Workflows) and check that it runs; then "Send test card". A test card that arrives switches the channel back on.',
  "teams.test": "Send test card",
  "teams.test.ok": 'Test card accepted by the flow of "{name}". Look in the Teams channel: it appears within a minute.',
  "teams.test.failed": 'The test card to "{name}" did not arrive. {why}',
  "teams.edit": "Change cards",
  "teams.rotate": "Replace URL",
  "teams.delete": "Remove",
  "teams.saved": "Saved.",
  "teams.deleted": 'Channel "{name}" removed. No more cards go there.',
  "teams.deleteTitle": 'Remove "{name}"?',
  "teams.deleteBody":
    "leadfair forgets the flow URL and drops the cards waiting for this channel. The flow in Teams stays; delete it there if nobody needs it.",
  "teams.deleteConfirm": "Remove channel",
  "teams.cancel": "Cancel",
  "teams.add": "Add a Teams channel",
  "teams.name": "Name",
  "teams.nameHint": 'How you recognise it here, e.g. "Sales Team – Messe".',
  "teams.scope": "Cards from",
  "teams.url": "Workflows URL",
  "teams.urlHint":
    "The URL the Workflows flow shows after you create it. It is a secret: leadfair stores it encrypted and shows only its last 6 characters.",
  "teams.url.host_not_allowed":
    'This is not a Teams Workflows URL. Copy the URL the flow "Post to a channel when a webhook request is received" shows.',
  "teams.url.office_connector":
    "This is an old Office 365 connector URL; Microsoft has retired them. Create a Workflows flow instead (see the guide).",
  "teams.url.not_a_workflow": 'The URL is incomplete. Copy the whole URL from the flow, including the part after "?".',
  "teams.url.not_https": "The URL must start with https://.",
  "teams.url.port_not_allowed": "The URL must not name another port. Copy it unchanged from the flow.",
  "teams.url.not_public": "This address is not on the internet.",
  "teams.url.not_a_url": "This is not a URL. Copy it unchanged from the flow.",
  "teams.url.too_long": "The URL is too long. Copy it unchanged from the flow.",
  "teams.cardTypes": "Which cards",
  "teams.language": "Card language",
  "teams.digestTime": "Evening summary at",
  "teams.digestTimeHint": "In the event's time zone, on each event day.",
  "teams.mentions": "@mention the account owner on key-account cards",
  "teams.saveAndTest": "Save and send test card",
  "teams.save": "Save",
  "teams.newUrl": "New Workflows URL",
  "teams.rotateHint": "Replaces the URL ending in …{tail}; a test card is sent right after.",
  "teams.rotateSave": "Replace and send test card",
  "teams.guide": "How to set it up in Teams (about 5 minutes)",
  "teams.guide.account":
    "Create the flow with a team or service account (for example sales-booth@…), not with your personal account. The flow belongs to the account that creates it: if that person leaves or loses access, the flow stops and no more cards arrive.",
  "teams.guide.step1": 'In Teams, open the channel, choose "…" (more options) → "Workflows".',
  "teams.guide.step2": 'Choose the template "Post to a channel when a webhook request is received".',
  "teams.guide.step3": 'Check the team and the channel, then "Add workflow".',
  "teams.guide.step4": 'Copy the URL Teams shows at the end ("Copy").',
  "teams.guide.step5":
    'Paste it below under "Workflows URL", choose the cards and select "Save and send test card". The test card appears in the channel.',
  "teams.guide.note":
    'Cards appear as posted by "Workflows" on behalf of the flow\'s account. leadfair pauses a channel when the flow stops answering and e-mails the workspace owners and admins once a day until it works again.',
  "teams.addr.col": "Teams",
  "teams.addr.button": "Teams address",
  "teams.addr.none": "no Teams address",
  "teams.addr.label": "Your Teams address",
  "teams.addr.labelOf": "Teams address of {name}",
  "teams.addr.modeDefault": "Sign-in e-mail ({email})",
  "teams.addr.modeCustom": "Another address",
  "teams.addr.modeOff": "No Teams address",
  "teams.addr.input": "Teams address",
  "teams.addr.hint": "The e-mail address or user name used in Teams, e.g. jonas.weber@kessler.example.",
  "teams.addr.save": "Save Teams address",
  "teams.addr.saved": "Teams address saved.",
  "teams.addr.savedOf": "Teams address of {name} saved.",
  "teams.addr.own": "Teams",
  "teams.addr.ownSub":
    'Colleagues reach you with "Teams chat" and "Teams call" on their phones, and key-account cards @mention you with this address.',
  "teams.status.confirmed": "Confirmed visible",
  "teams.status.workingHint":
    "The flow accepted the cards. Whether they appear in the channel only you can see in Teams.",
  "teams.why.cooldown": "Wait a few seconds before the next test card.",
  "teams.verify.ask": "Do you see the test card in the Teams channel?",
  "teams.verify.yes": "I see it in Teams",
  "teams.verify.no": "It is not there",
  "teams.verify.mention": "My name is highlighted as an @mention in the card",
  "teams.verify.done": 'Confirmed: cards of "{name}" are visible in Teams.',
  "teams.verify.trouble":
    "Not there? Check: private channels are not supported (use a standard channel); open Teams → Workflows → the flow → run history; the flow's account must still be a member of the team. Then send another test card.",
  "teams.owner": "Flow owner: {owner}",
  "teams.owner.unknown": "Flow owner unknown",
  "teams.owner.label": "Flow owner (account that created the flow)",
  "teams.owner.hint":
    "E.g. sales-booth@… or the name of the person. leadfair shows it here and in the warning mail, and warns you when that person leaves the workspace.",
  "teams.owner.left":
    "{owner} is no longer a member of this workspace. If they left the company, the flow stops: add a co-owner in Power Automate or create the flow again with a service account.",
  "teams.owner.personal":
    "This flow belongs to a person's account. If that person leaves, the cards stop: add a co-owner (Power Automate → My flows → the flow → Owners) or move it to a service account.",
  "teams.dropped":
    "{n, plural, one {# card was dropped while the channel could not post (older than 6 hours).} other {# cards were dropped while the channel could not post (older than 6 hours).}}",
  "teams.hideCapturedBy": "Hide who captured (cards leave out the colleague's first name)",
  "teams.hideCapturedByHint":
    "Without it, top-lead and key-account cards name the colleague, so the channel history shows who captured which top lead. The evening summary never shows per-person figures unless the works-council switch is on.",
  "teams.addAnother": "Add another channel",
  "teams.guide.step0":
    "Sign in to Teams (or make.powerautomate.com) as the team or service account. It needs a Teams licence and must be a member of this team. The flow belongs to whoever is signed in.",
  "teams.guide.step6":
    "Or keep your own account and add a co-owner right away: Power Automate → My flows → the flow → Edit → Owners → add the IT group or the service account. Enter the owner below.",
  "teams.guide.private": "Private and shared channels are not supported by this flow: use a standard channel.",
  "teams.addr.notChecked": "sign-in e-mail, not checked",
  "teams.addr.invalid": "Enter the address used in Teams, e.g. jonas.weber@kessler.example.",
  "teams.addr.needsAdmin":
    "This address is outside your workspace's sign-in domains. An owner or admin can set it for you on the Team page.",
  "teams.addr.taken": "A colleague already uses this Teams address.",
  "teams.addr.close": "Close",
  "teams.dom.title": "Teams domain differs from the sign-in domain?",
  "teams.dom.sub":
    'Members on "sign-in e-mail" get the same name in the Teams domain (e.g. weber-antriebe.de → weberantriebe.onmicrosoft.com). Addresses set by hand stay.',
  "teams.dom.from": "Sign-in domain",
  "teams.dom.to": "Teams domain",
  "teams.dom.apply": "Replace domain for all defaults",
  "teams.dom.done": "{n, plural, one {# Teams address changed.} other {# Teams addresses changed.}}",
} as const;
// @relation(US-261, US-248-AC4, US-248-AC5, US-248-AC6, scope=range_end)
