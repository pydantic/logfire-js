---
'logfire': patch
---

Keep managed variable defaults the same for every caller, also when they hold class instances. After a failed lookup or render, `get()` now rebuilds the instances through the codec, and it no longer returns the original. The text of a default that holds class instances, getters, or functions is read once, when you define the variable, so a later change to that object does not change its text. The text of any other object default is read once too, at the latest when the codec parses a managed value, because a codec can put a part of the default into that value, as `{ ...DEFAULTS, ...value }` does. What a caller adds to that part no longer becomes a template in that default. Assign a new object to change such a default.

Regex conditions now match in time proportional to the length of the value, except patterns with look-around, back-references, modifier groups, or very large repeat counts.

Resolution spans scrub the value and the error also without a runtime package, and withhold a value whose variable has a sensitive name behind an alias. `get()` accepts `attributes` that are not an object, and the update stream does not follow redirects.
