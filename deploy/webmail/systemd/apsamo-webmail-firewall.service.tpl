# Apsamo Mail inbox: egress allow-list and optional SNAT for the webmail
# container (deploy/webmail/firewall.sh). Installed by install.sh as
# /etc/systemd/system/apsamo-webmail-firewall.service. PartOf= makes it
# re-apply whenever Docker restarts (Docker re-creates its own chains).
[Unit]
Description=Apsamo Mail inbox container firewall
After=docker.service
Requires=docker.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=__WEBMAIL_DIR__/firewall.sh apply
ExecStop=__WEBMAIL_DIR__/firewall.sh remove

[Install]
WantedBy=multi-user.target docker.service
