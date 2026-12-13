export function greeting(member) {
  if (member === null || member.name === "") return "Hello, guest";
  return `Hi, ${member.name}`;
}
