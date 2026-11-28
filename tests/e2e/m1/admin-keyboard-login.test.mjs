import assert from 'node:assert/strict';
import test from 'node:test';
import { adminKeyboardLogin } from './admin-keyboard-login.mjs';
import { withJourneyDiagnostics } from './journey-diagnostics.mjs';

for (const failedStep of [
  'email',
  'password',
  'button',
  'response',
  'heading',
]) {
  test(`Admin ${failedStep} failure has a safe localized diagnostic`, async () => {
    const error = new assert.AssertionError({ message: 'private credential' });
    const lines = [];
    const fail = (step) => {
      if (step === failedStep) throw error;
    };
    const email = {};
    const button = {};
    const staff = {
      keyboard: {
        type: async () => {},
        press: async (key) => {
          if (key === 'Tab') fail('password');
        },
      },
      getByLabel: () => ({ evaluate: async () => true }),
      getByRole: (role) =>
        role === 'button' ? button : { waitFor: async () => fail('heading') },
    };
    const labels = {
      email: 'admin-email-focus',
      password: 'admin-password-focus',
      button: 'admin-login-button-focus',
      response: 'admin-login-response',
      heading: 'admin-login-heading',
    };
    await assert.rejects(
      withJourneyDiagnostics(
        (stage) =>
          adminKeyboardLogin({
            staff,
            staffEmail: email,
            adminPassword: 'private credential',
            tabTo: async (_, control) =>
              fail(control === email ? 'email' : 'button'),
            responseTo: () => Promise.resolve({}),
            expectResponse: async () => fail('response'),
            stage,
          }),
        (line) => lines.push(line),
      ),
      (actual) => actual === error,
    );
    assert.deepEqual(lines, [
      `M1 browser failure: stage=${labels[failedStep]} category=assertion`,
    ]);
  });
}
