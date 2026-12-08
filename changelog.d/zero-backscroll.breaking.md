- **Operators:** `SLACK_BACKSCROLL_LIMIT=0` now disables automatic backscroll
  instead of warning and falling back to 50 messages. The CLI now accepts only
  decimal digits in the range 0–1000 (surrounding whitespace is trimmed); an
  empty, signed, fractional, malformed or out-of-range value now stops startup.
  Before, such a value made the server warn and use 50, except that a leading
  `+` was accepted. Replace values such as `0junk`, `0.5` or `off` with `0` to
  disable it; unset the variable or set it to `50` to keep the default
  automatic history read. Valid non-zero limits and explicit `fetch_history` /
  `fetch_thread` reads (feature set `slack.history`) are unchanged. The
  effective backscroll value is now logged at startup. A server constructed
  without the new `backscrollLimit` option, as by an embedding host, still
  reads the variable once on first use and still warns and uses 50 for an
  invalid value; only `0` changes there, to disable automatic backscroll.
