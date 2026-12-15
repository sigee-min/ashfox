import { checkSettings } from './support/checksettings';
checkSettings(true).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
