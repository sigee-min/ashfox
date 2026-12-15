import { checkSettings } from './support/checksettings';
checkSettings(false).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
