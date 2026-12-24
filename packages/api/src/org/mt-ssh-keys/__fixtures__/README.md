# SSHSIG differential fixtures (design 2026-07-19 rev 4)

Real `ssh-keygen -Y sign` outputs over `payload.txt`, one per accepted key type
(ed25519 · rsa-2048 · ecdsa nistp256/384/521) + a wrong-namespace negative
(`sig_wrong_ns.sig`, namespace `wrong-namespace`).

Signing namespace: `azure-spot-vm/key-possession/v1`.
Regenerate (private keys are throwaway and NOT committed):
  ssh-keygen -q -t <type> -N '' -f key
  printf %s "$(cat payload.txt)" | ssh-keygen -Y sign -f key -n azure-spot-vm/key-possession/v1 - > sig.sig
