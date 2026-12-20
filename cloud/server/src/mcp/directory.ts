import { AdminGetUserCommand, CognitoIdentityProviderClient, UserNotFoundException } from '@aws-sdk/client-cognito-identity-provider';

/**
 * Whether an assistant key's person may still use Updraft: asked on every MCP request, so
 * disabling or deleting someone in the user pool switches off every key they hold at once.
 * Throws when the pool cannot answer; the endpoint then refuses with 503 (fail closed).
 */
export interface UserDirectory {
  mayUse(user: { sub: string; username: string }): Promise<boolean>;
}

export function cognitoDirectory(userPoolId: string, client = new CognitoIdentityProviderClient({})): UserDirectory {
  return {
    async mayUse({ sub, username }) {
      try {
        const out = await client.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: username }));
        // The same username for someone else (deleted, then signed up again) is not the key's person.
        const userSub = out.UserAttributes?.find((a) => a.Name === 'sub')?.Value;
        return out.Enabled === true && userSub === sub;
      } catch (err) {
        if (err instanceof UserNotFoundException) return false;
        throw err;
      }
    },
  };
}
