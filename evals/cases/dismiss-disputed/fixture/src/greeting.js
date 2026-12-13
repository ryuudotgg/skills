export function greeting(member) {
  if (member === null) return "Hello, guest";

  return `Helo, ${member.name}`;
}
