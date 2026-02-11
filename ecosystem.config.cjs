// PM2 Ecosystem Configuration for Smart Scraper
// 
// Start all:  pm2 start ecosystem.config.cjs
// Stop all:   pm2 stop all
// Logs:       pm2 logs
// Monitor:    pm2 monit

module.exports = {
  apps: [
    {
      name: 'scraper-server',
      script: 'npx',
      args: 'tsx server/_core/index.ts',
      cwd: __dirname,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      max_memory_restart: '1G',
      kill_timeout: 30000,
      env: { NODE_ENV: 'development' },
      env_production: { NODE_ENV: 'production' },
    },
    {
      name: 'scraper-worker',
      script: 'npx',
      args: 'tsx server/worker-v2.ts',
      cwd: __dirname,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      max_memory_restart: '2G',
      kill_timeout: 30000,
      env: { NODE_ENV: 'production' },
    },
  ],
};
