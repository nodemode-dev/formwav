import { fetchHealth } from "../../io/engine-client";
import { register } from "../registry";

register({
  id: "engine-link",
  setup(engine) {
    const attempt = (left: number): void => {
      fetchHealth()
        .then((reply) => engine.setLink({ status: "ready", engineVersion: reply.version, coreVersion: reply.core ?? null }))
        .catch(() => {
          if (left > 0) window.setTimeout(() => attempt(left - 1), 1000);
          else engine.setLink({ status: "offline", engineVersion: null });
        });
    };
    attempt(5);
  },
});
