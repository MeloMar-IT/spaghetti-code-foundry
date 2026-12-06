# Sourced (not run) by a test step: lets Node and pytest tests record what each test file does.
# Sets FACTORY_TEST_ACTIVITY_FILE, adds the Node preload to NODE_OPTIONS and the pytest plugin to PYTHONPATH and
# PYTEST_PLUGINS. Does nothing when FACTORY_VAR_TEST_ACTIVITY=no, or when something it needs is not there. Safe to
# source twice. See docs/USER_GUIDE.md.
if [ "$FACTORY_VAR_TEST_ACTIVITY" != no ] && [ -n "$FACTORY_TEST_REPORT_DIR" ] && [ -n "$FACTORY_TOOLS" ]; then
  _ta="$FACTORY_TOOLS/test-activity"
  case "$_ta" in
    /*)
      export FACTORY_TEST_ACTIVITY_FILE="$FACTORY_TEST_REPORT_DIR/test-activity.jsonl"
      # Node reads a double-quoted path here; a path with a quote or backslash is left out.
      case "$_ta" in
        *\"*|*\\*) ;;
        *) if [ -f "$_ta/preload.cjs" ]; then
             case " $NODE_OPTIONS" in
               *"/test-activity/preload.cjs"*) ;;
               *) export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require \"$_ta/preload.cjs\"" ;;
             esac
           fi ;;
      esac
      # PYTHONPATH and PYTEST_PLUGINS are set together, and only when the path can be written safely.
      case "$_ta" in
        *:*|*,*) ;;
        *) if [ -f "$_ta/factory_test_activity.py" ]; then
             case ":$PYTHONPATH:" in
               *":$_ta:"*) ;;
               *) export PYTHONPATH="$_ta${PYTHONPATH:+:$PYTHONPATH}"
                  export PYTEST_PLUGINS="factory_test_activity${PYTEST_PLUGINS:+,$PYTEST_PLUGINS}" ;;
             esac
           fi ;;
      esac ;;
  esac
  unset _ta
fi
