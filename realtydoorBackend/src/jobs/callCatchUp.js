const cron = require('node-cron');
const logger = require('../lib/logger');

// Every 10 minutes: read MCube's call list for the last two hours and record any call whose webhook report never arrived, then retry
// copying recordings into our storage. Does nothing until MCUBE_API_TOKEN is set. Production runs jobs only where RUN_JOBS is not false.
function start() {
  cron.schedule('*/10 * * * *', async () => {
    if (!process.env.MCUBE_API_TOKEN) return;
    try {
      const r = await require('../modules/telephony/telephony.service').catchUp();
      if (r.recorded || r.copied) logger.info('[CallCatchUpJob] done', r);
    } catch (err) {
      logger.error('[CallCatchUpJob] failed', { error: err.message });
    }
  });
  logger.info('[Jobs] Call catch-up job scheduled (every 10 minutes)');
}

module.exports = { start };
