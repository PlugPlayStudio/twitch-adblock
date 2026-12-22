// PM2 >= 5.3 supports ESM config files when "type": "module" is set in package.json.
export default {
  apps: [
    {
      name: 'twitch-adblock-backend',
      script: './src/server.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '256M',
      env: {
        NODE_ENV: 'production',
      },
      error_file: './logs/pm2-error.log',
      out_file: './logs/pm2-out.log',
      merge_logs: true,
      time: true,
    },
  ],
};
