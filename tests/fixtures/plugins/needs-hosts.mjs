// A plugin that declares what it needs (#1771): one option, one secret named by an option, and two hosts.
export const needs = {
  settings: ["site", "token_name"],
  secrets: [{ option: "token_name" }],
  hosts: ["declared.example.invalid", { option: "site" }],
};

export function register(api) {
  // the plugin uses its declared secret; the value goes nowhere
  api.secret(api.options.token_name);
}
