<?php
/**
 * Apsamo Mail: single sign-on only.
 *
 * Installed by deploy/webmail/install.sh into
 * data/_data_/_default_/plugins/apsamo-sso-only/ and enabled through
 * application.ini ([plugins] enable = On, enabled_list = "apsamo-sso-only").
 *
 * SnappyMail's own sign-in is the JSON action "Login" (Actions\User::DoLogin).
 * ServiceActions::ServiceJson runs the hook "json.before-Login" right before
 * it (hook names are lower-cased by the plugin manager). This plugin throws
 * there, so a password alone can no longer open a session through
 * SnappyMail's form or API: the only way in is ?Sso with a hash from the
 * Apsamo bridge, which first checks the 2FA-complete Mailcow session (sign-in
 * page) or the panel's HMAC (panel). Already established sessions, the
 * "remember me" token and ?Sso are not touched.
 *
 * Nothing is written to auth.log for a refused attempt: no password reaches
 * IMAP, so there is nothing to guess against here.
 */
class ApsamoSsoOnlyPlugin extends \RainLoop\Plugins\AbstractPlugin
{
	const
		NAME        = 'Apsamo SSO only',
		AUTHOR      = 'Apsamo',
		URL         = 'https://apsamo.com/',
		VERSION     = '1.0',
		RELEASE     = '2026-12-01',
		REQUIRED    = '2.36.0',
		CATEGORY    = 'Login',
		LICENSE     = 'MIT',
		DESCRIPTION = 'Refuses the JSON Login action; sign-in only through the Apsamo SSO bridge (?Sso).';

	public function Init() : void
	{
		$this->addHook('json.before-login', 'RefusePasswordLogin');
		// Additional accounts are off in application.ini; refuse their setup
		// here as well, since it also takes a bare password.
		$this->addHook('json.before-accountsetup', 'RefusePasswordLogin');
	}

	public function RefusePasswordLogin() : void
	{
		\SnappyMail\Log::notice('APSAMO', 'Password login refused: sign in through the Apsamo sign-in page');
		throw new \RainLoop\Exceptions\ClientException(\RainLoop\Notifications::AuthError);
	}
}
