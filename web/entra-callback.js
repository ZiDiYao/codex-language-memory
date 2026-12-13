import { broadcastResponseToMainFrame } from '@azure/msal-browser/redirect-bridge';
// The SDK checks protocol state and removes callback details before relaying.
broadcastResponseToMainFrame().catch(() => {
  history.replaceState({}, '', '/auth/callback');
  document.body.textContent = 'Sign-in could not be completed. Return to Sayrove and try again.';
});
