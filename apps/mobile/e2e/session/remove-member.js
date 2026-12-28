// Maestro runScript: remove the invited member (EMAIL) through the API as the owner (OWNER token).
const members = json(http.get(`${API}/api/members`, { headers: { authorization: `Bearer ${OWNER}` } }).body);
const m = members.find((x) => x.email === EMAIL);
http.request(`${API}/api/members/${m.userId}`, { method: "DELETE", headers: { authorization: `Bearer ${OWNER}` } });
