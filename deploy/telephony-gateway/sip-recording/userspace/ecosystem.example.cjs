const path = require("node:path");

module.exports = {
  apps: ["media", "collector", "sip"].map(role => ({
    name: `homolog-sip-recording-${role}`,
    script: "/bin/sh",
    interpreter: "none",
    args: [path.join(__dirname, "run.sh"), role],
    env: { RECORDING_CONFIG_DIRECTORY: "/etc/inpulse-sip-recording" },
    autorestart: true,
    exp_backoff_restart_delay: 1000,
    kill_timeout: 5000,
  })),
};
