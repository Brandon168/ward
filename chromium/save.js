  const duplicate = logins.some((i) => i.password === password && (!username || i.username.toLowerCase() === lower));
  const decision = bw.ward().offer(!!username, !!logins.length, !!same.length, duplicate);
  if (!decision) return session.remove(key);
  const offer = decision === 2 ? { kind: 'update', a: same[0].a, id: same[0].id, username: same[0].username } : { kind: 'add', username, vault: onlyVault(v)?.id };
