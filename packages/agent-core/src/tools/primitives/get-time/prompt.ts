export const GET_TIME_TOOL_NAME = 'getTime' as const;

export const GET_TIME_TOOL_PROMPT = [
  'Get the current date and time for a location. Use it whenever the answer depends on the current time; never state a time from memory. Both `location` and `description` are required.',
  '',
  'Examples:',
  '1. "What\'s the time?" with a known user location: getTime({"location":"Kampala, Uganda","description":"Checking your local time"})',
  '2. "What time is it in Tokyo?": getTime({"location":"Tokyo, Japan","description":"Checking the time in Tokyo"})',
  '3. "Is it too late to call London?": getTime({"location":"Europe/London","description":"Checking the time in London"}), then answer from the result.',
  '4. "What\'s the time?" with no known location: do not call the tool with an invented place; ask the user which city they are in.',
  '5. Comparing two places: call once per place.',
  'Wrong: getTime({}), getTime({"location":"here","description":"time"}), extra arguments such as "format", or replying with a time without calling the tool.',
  'The example city in (1) is only an example: always use this user\'s actual location.',
].join('\n');
