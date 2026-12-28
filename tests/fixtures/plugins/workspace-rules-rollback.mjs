// The team rules live in the plugin's own store; the Foundry never saves them.
const TEAMS = [
  { id: "team-api", name: "API team", members: ["6f1c2a3e-0000-4000-8000-000000000001"], limits: {}, review_rules: "NO RAW SQL\n" },
];

export function register(api) {
  // Set options: { omit_review_rules: true } before you go back; remove it after the upgrade.
  const omit = api.options.omit_review_rules === true;
  api.workspaces({
    list: () => TEAMS.map(({ review_rules, ...team }) => (omit || review_rules === undefined ? team : { ...team, review_rules })),
  });
}
