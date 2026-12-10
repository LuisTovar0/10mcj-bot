export default {
  "/mini-app/api/**": {
    target: `http://127.0.0.1:${process.env.MINI_APP_BOT_PORT || 15000}`,
  },
};
