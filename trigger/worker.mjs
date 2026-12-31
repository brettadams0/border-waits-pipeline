// The Worker's entry. It may export handlers only: the runtime refuses to start on an exported constant.
import { check } from './check.mjs';

export default {
  async scheduled(controller, env) {
    await check(env, { now: controller.scheduledTime });
  },
};
