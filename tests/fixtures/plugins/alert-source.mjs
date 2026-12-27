// A plugin with one alert source that always fires the same alert. `globalThis.__scfAlertPolls` counts its polls.
export function register(api) {
  api.alertSource({
    name: "fixture",
    poll() {
      globalThis.__scfAlertPolls = (globalThis.__scfAlertPolls ?? 0) + 1;
      return [{ key: "a1", title: "Disk full", text: "The disk of db-1 is full." }];
    },
  });
}
