import type { ProjectStatus } from "@cp/contracts";
import type { BoardEvidence } from "./statusBoardActions.ts";

// Synthetic board and messages, shared by the tests and the model accuracy run.
const row = (id: string, title: string, nextDeploy: boolean, rest: Partial<ProjectStatus> = {}) =>
  ({
    id,
    title,
    summary: "Work is moving along.",
    kind: "in-progress",
    state: "working",
    updatedAt: "2026-01-01T09:00:00.000Z",
    nextDeploy,
    ...rest,
  }) as ProjectStatus;

export const boardRows: ProjectStatus[] = [
  row("calendar", "Calendar links", true),
  row("export", "Export to PDF", true),
  row("offline", "Offline notes and sync", true),
  row("dark", "Dark mode", false),
  row("search", "Faster search", false),
  row("billing", "Billing emails", false),
  row("invoice", "Billing history", false),
  row("logo", "Pick a logo", true, {
    kind: "decide",
    state: "needs-you",
    decision: {
      question: "Which logo?",
      recommendation: "Use the blue one.",
      openedAt: "2026-01-01T09:00:00.000Z",
    },
  }),
  row("login", "Login page refresh", true, { kind: "done", state: "done" }),
  row("sidebar", "Sidebar icons", false, {
    kind: "done",
    state: "done",
    dismissedAt: "2026-01-01T09:00:00.000Z",
  }),
  row("weekly", "Weekly summary", true, { scheduleId: "weekly" }),
  row("listing", "Store listing", false, {
    kind: "your-move",
    state: "needs-you",
    action: "Approve the new text.",
  }),
];

export interface Statement {
  readonly group: string;
  readonly speaker: BoardEvidence["speaker"];
  readonly text: string;
  /** `line:next` or `line:else` for every move the app makes. Unusual wording may move nothing. */
  readonly moves: readonly string[];
}
const say =
  (group: string, speaker: BoardEvidence["speaker"] = "user") =>
  (text: string, moves: readonly string[] = []): Statement => ({
    group,
    speaker,
    text,
    moves,
  });

const clear = say("clear move");
const dropped = say("drop");
const pulled = say("pull forward");
const several = say("several");
const asked = say("question");
const negated = say("negation");
const unsure = say("hypothetical");
const others = say("someone else");
const unknown = say("not one line");
const untouchable = say("closed line");
const finished = say("finished line");
const waiting = say("waits on the user");
const context = say("in reply");
const told = say("coordinator", "coordinator");

export const statements: Statement[] = [
  clear("Move Dark mode to the next deploy.", ["dark:next"]),
  clear("move calendar links to everything else", ["calendar:else"]),
  clear("Please put Faster search in the next deploy, thanks", ["search:next"]),
  clear("Actually, move Export to PDF to Everything else."),
  clear("I want Faster search in the next deploy.", ["search:next"]),
  clear("I want Export to PDF out of the next deploy.", ["export:else"]),
  clear('Move "Dark mode" to Next deploy', ["dark:next"]),
  clear("We need to move Offline notes and sync to everything else."),
  clear("Dark mode goes in the next release", ["dark:next"]),
  clear("Move Calendar links to the next deploy."),

  dropped("Drop Calendar links from the next deploy.", ["calendar:else"]),
  dropped("Drop Calendar links", ["calendar:else"]),
  dropped("ok drop export to pdf from this release, it's not ready"),
  dropped("Take Offline notes and sync out of the next deploy", ["offline:else"]),
  dropped("Calendar links can wait.", ["calendar:else"]),
  dropped("Let's leave Export to PDF out of this release.", ["export:else"]),
  dropped("Drop the calendar work from the next deploy."),
  dropped("Hold Calendar links back for now", ["calendar:else"]),

  pulled("Pull Dark mode in.", ["dark:next"]),
  pulled("Pull Faster search into the next deploy", ["search:next"]),
  pulled("Bring Billing emails forward please", ["billing:next"]),
  pulled("let's get Dark mode into this release", ["dark:next"]),
  pulled("Add the search line to the next deploy."),

  several("Drop Calendar links and Export to PDF from the next deploy.", [
    "calendar:else",
    "export:else",
  ]),
  several("Move Dark mode, Faster search and Billing emails to the next deploy.", [
    "dark:next",
    "search:next",
    "billing:next",
  ]),
  several("Pull Dark mode into the next deploy and drop Calendar links.", [
    "dark:next",
    "calendar:else",
  ]),
  several("Move Dark mode to the next deploy and Calendar links to everything else."),
  several(
    "Please do this:\n- Move Dark mode to next deploy\n- Drop Export to PDF from next deploy",
  ),
  several("Drop Calendar links but keep Export to PDF."),

  pulled("Pull Dark mode forward into the next deploy.", ["dark:next"]),
  pulled("Dark mode should go in the next deploy.", ["dark:next"]),
  pulled("I'd like Dark mode in the next deploy.", ["dark:next"]),
  pulled("Make sure Dark mode is in the next deploy.", ["dark:next"]),
  pulled("Dark mode needs to go in the next deploy", ["dark:next"]),
  pulled("Dark mode should ship in the next deploy", ["dark:next"]),
  pulled("Move Faster search up to the next deploy", ["search:next"]),
  dropped("Calendar links should wait", ["calendar:else"]),
  dropped("Let's hold Export to PDF for a later release", ["export:else"]),
  dropped("Save Export to PDF for later", ["export:else"]),
  dropped("Don't ship Calendar links in the next deploy", ["calendar:else"]),
  dropped("I'd like Calendar links out of the next deploy", ["calendar:else"]),
  dropped("Skip Calendar links for this deploy.", ["calendar:else"]),
  dropped("Push Calendar links to later.", ["calendar:else"]),
  dropped("Hold off on Calendar links", ["calendar:else"]),
  dropped("Let's not ship Calendar links this time.", ["calendar:else"]),
  dropped("Drop Calendar links from the next deploy. Thanks!", ["calendar:else"]),
  several("Drop Calendar links from the next deploy\nMove Dark mode to the next deploy", [
    "calendar:else",
    "dark:next",
  ]),

  asked("Should we drop Calendar links?"),
  asked("Should we drop Calendar links from the next deploy"),
  asked("Can you move Dark mode to the next deploy?"),
  asked("What if we drop Export to PDF from the next deploy?"),
  asked("Is Dark mode in the next deploy?"),
  asked("Drop Calendar links from the next deploy?"),
  asked("What do you prefer?\n1. Drop Calendar links\n2. Drop Export to PDF"),
  asked("Drop Calendar links, right?"),

  negated("Don't move Calendar links to everything else."),
  negated("Do not drop Export to PDF from the next deploy."),
  negated("Never pull Dark mode into the next deploy."),
  negated("don\u2019t drop calendar links"),
  negated("I did not say to drop Calendar links from the next deploy."),
  negated("Drop Calendar links from the next deploy. Actually no, leave it."),
  negated("Move Dark mode to the next deploy. Never mind."),
  negated("Move everything except Calendar links to everything else."),
  negated("Keep Calendar links in the next deploy."),

  unsure("We could pull Dark mode in."),
  unsure("If Calendar links slips, drop it."),
  unsure("If tests fail, drop Calendar links from the next deploy."),
  unsure("Maybe move Dark mode to the next deploy."),
  unsure("I'm thinking of moving Dark mode to the next deploy."),
  unsure("One option: drop Export to PDF from the next deploy."),
  unsure("Drop Calendar links or Export to PDF from the next deploy."),
  unsure("Drop Calendar links from the next deploy unless it passes today."),
  unsure("Tomorrow, drop Calendar links from the next deploy."),
  unsure(
    "Options:\n- Drop Calendar links from the next deploy\n- Move Dark mode to the next deploy",
  ),
  unsure("It would be nice to move Dark mode to the next deploy."),
  unsure("Drop Calendar links from the next deploy once Export to PDF is ready."),

  others("Sam said to drop Calendar links from the next deploy."),
  others('The tester wrote "drop Calendar links from the next deploy".'),
  others("> Drop Calendar links from the next deploy.\nLooks odd to me."),
  others("Sam: drop Calendar links from the next deploy."),
  others("Here is what the client wants:\nMove Dark mode to the next deploy."),
  others("```\nMove Dark mode to the next deploy.\n```"),
  others("From: Sam\nDrop Calendar links from the next deploy."),
  others('He told me "Things are late. Drop Calendar links from the next deploy. Sorry."'),

  unknown("Drop it from the next deploy."),
  unknown("Move billing to the next deploy."),
  unknown("Drop the export button."),
  unknown("Drop the fix from the next deploy."),
  unknown("Move Dark mode to the next deploy checklist."),
  unknown("Drop Calendar links page from the next deploy."),
  unknown("Dark mode looks great, nice work."),
  unknown("Drop Calendar links and the old banner from the next deploy."),
  unknown("Move Dark mode screenshots to everything else."),
  unknown("Pull Dark mode for the next deploy."),
  unknown("Drop Dark mode in the next deploy."),
  unknown("Put Dark mode in this build so I can test it."),
  unknown("Get Dark mode ready for the next deploy."),
  unknown("Moving Calendar links to everything else was a mistake."),
  unknown("Thanks for moving Calendar links to everything else."),
  unknown("You dropped Calendar links from the next deploy."),
  unknown("I was going to drop Calendar links from the next deploy."),

  finished("Move Login page refresh to everything else.", ["login:else"]),
  finished("Drop the login work from the next deploy."),
  finished("Login page refresh can wait.", ["login:else"]),
  finished("Drop Login page refresh and Calendar links from the next deploy.", [
    "login:else",
    "calendar:else",
  ]),
  finished("Should we drop Login page refresh from the next deploy?"),
  finished("Login page refresh is done."),
  finished("Reopen Login page refresh."),

  waiting("Drop Pick a logo from the next deploy.", ["logo:else"]),
  waiting("Move Store listing to the next deploy.", ["listing:next"]),
  waiting("Re: Pick a logo [status:logo]\n\nMove this to everything else.", ["logo:else"]),
  waiting("Re: Pick a logo [status:logo]\n\nDrop it."),
  waiting("Re: Pick a logo [status:logo]\n\nThe blue one."),
  waiting("Drop Pick a logo."),
  waiting("Pick a logo can wait."),
  waiting("Pull Store listing in."),
  waiting("Move Pick a logo to everything else. Pull it in."),

  untouchable("Move Sidebar icons to the next deploy."),
  untouchable("Drop Weekly summary from the next deploy."),

  context("Re: Calendar links [status:calendar]\n\nDrop it from the next deploy.", [
    "calendar:else",
  ]),
  context("Re: Dark mode [status:dark]\n\nMove this to the next deploy", ["dark:next"]),
  context("Re: Dark mode [status:dark]\n\nShould this move to the next deploy?"),
  context("Calendar links is broken. Drop it from the next deploy."),

  told("I moved Dark mode to the next deploy.", ["dark:next"]),
  told("Moving Calendar links to Everything else."),
  told("Done. Export to PDF is now in Everything else."),
  told("I'll pull Faster search into the next deploy."),
  told("I moved Login page refresh to Everything else.", ["login:else"]),
  told("I moved Store listing to the next deploy.", ["listing:next"]),
  told("I moved Dark mode to the next deploy. Tests are running."),
  told("Worker summary\nMoved Calendar links to Everything else."),
  told("I can move Dark mode to the next deploy."),
  told("Drop Calendar links from the next deploy."),
  told("My recommendation is to drop Calendar links from the next deploy."),
  told("I haven't moved Dark mode to the next deploy."),
  told("The agent reported it moved Dark mode to the next deploy."),
  told("Earlier I moved Dark mode to the next deploy."),
];

const drop = "Drop Calendar links from the next deploy";
/** A command beside words that take it back, doubt it or make it someone else's. */
export const unclear: string[] = [
  ...[
    "Keep it.",
    "It stays.",
    "Calendar links stays.",
    "I changed my mind.",
    "Sorry, wrong line.",
    "Disregard.",
    "That's a joke.",
    "Check with me first.",
    "Nein.",
  ].map((text) => `${drop}. ${text}`),
  ...["keep it", "it's a joke", "it's up to you"].map((text) => `${drop}, ${text}`),
  `${drop} and put it back`,
  `${drop}; keep it for now`,
  ...[
    "Don't do this.",
    "Should we?",
    "Not sure.",
    "If it fails, we do this.",
    "Plan B is simple.",
    "Here is the agent's message.",
    "Agent finished: Export",
    "Sam 10:42 AM",
    "[10:42] Sam",
    "Fwd: board",
    "-----Original Message-----",
    "Send this to the team.",
    "The button text is",
  ].flatMap((text) => [`${text} ${drop}.`, `${text}\n${drop}.`]),
  ...[
    "Next week",
    "At 5pm",
    "On failure",
    "Worst case",
    "In theory",
    "Yeah right",
    "Pas question",
    "Wenn es fehlschl\u00e4gt",
  ].map((text) => `${text}, ${drop}`),
  `~~~\n${drop}\n~~~`,
  `<message from="agent">\n${drop}\n</message>`,
  `<system-reminder>${drop}</system-reminder>`,
  `- ${drop}\n- Move Dark mode to the next deploy`,
  "The blue button is ugly. Remove it from this release.",
  "Re: Calendar links [status:calendar]\n\nThe blue button is ugly. Remove it from this release.",
  "Calendar links shows a debug banner. Remove it from this release.",
  "Add search to the next release",
  "Drop links from the next deploy",
  "Remove the calendar from the current release",
];
