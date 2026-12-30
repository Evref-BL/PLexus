// Made by scripts/update-tool-list.mjs from an image: run it, and do not edit this.
import type { ReleaseTools } from "../mcp/releaseTools.js";

export const pharoMcpTools: ReleaseTools = {
  "version": "4.19.0",
  "hosts": [
    {
      "name": "claude-code"
    },
    {
      "name": "antigravity-client"
    },
    {
      "name": "codex-mcp-client",
      "from": "0.142.2"
    }
  ],
  "tools": [
    {
      "annotations": {
        "destructiveHint": false
      },
      "description": "Create a class in the running image, or several sharing one definition.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "tag": {
            "default": "",
            "description": "Tag within the package.",
            "type": "string"
          },
          "superclass": {
            "default": "Object",
            "description": "Superclass name. Trait creates a trait.",
            "type": "string"
          },
          "classSlots": {
            "items": {
              "description": "Slot name or definition.",
              "type": "string"
            },
            "description": "Class-side instance variables, as slots takes them.",
            "type": "array"
          },
          "layout": {
            "description": "Layout class, a subclass of AbstractLayout such as VariableLayout.",
            "type": "string"
          },
          "name": {
            "items": {
              "type": "string"
            },
            "description": "Name of the class to create, or several names sharing the other arguments.",
            "type": [
              "string",
              "array"
            ]
          },
          "comment": {
            "description": "Class comment.",
            "type": "string"
          },
          "slots": {
            "items": {
              "description": "Slot name or definition.",
              "type": "string"
            },
            "description": "Instance variables, each a name or a definition such as title => ObservableSlot.",
            "type": "array"
          },
          "traits": {
            "items": {
              "type": "string"
            },
            "description": "Traits the class uses, class side included.",
            "type": "array"
          },
          "sharedVariables": {
            "items": {
              "type": "string"
            },
            "description": "Class variable names.",
            "type": "array"
          },
          "package": {
            "description": "Package for the class, created if missing.",
            "type": "string"
          },
          "sharedPools": {
            "items": {
              "type": "string"
            },
            "description": "Shared pools the class reads variables from.",
            "type": "array"
          }
        },
        "required": [
          "name",
          "package"
        ],
        "additionalProperties": false
      },
      "title": "Create Class",
      "name": "class_create"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "Get classes or traits by name as their Tonel files, a page at a time. Offset 0 answers the comment and definition (superclass, slots, traits, variables, pools, package), later offsets the methods of both sides. class_search lists superclasses and subclasses.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "name": {
            "items": {
              "type": "string"
            },
            "description": "Class name, or several class names.",
            "type": [
              "string",
              "array"
            ]
          },
          "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "Index of the first result. A cut-short result gives the next offset.",
            "default": 0
          }
        },
        "required": [
          "name"
        ],
        "additionalProperties": false
      },
      "title": "Get Class",
      "name": "class_get"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Remove classes in one change. Warnings, such as remaining references, stop it unless force is true.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "force": {
            "default": false,
            "description": "Remove despite warnings, which are reported either way.",
            "type": "boolean"
          },
          "name": {
            "items": {
              "type": "string"
            },
            "description": "Class name, or several removed together so references between them do not block it.",
            "type": [
              "string",
              "array"
            ]
          }
        },
        "required": [
          "name"
        ],
        "additionalProperties": false
      },
      "title": "Remove Classes",
      "name": "class_remove"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "Search classes by name or tag within a scope: the packages, classes, superclasses, subclasses or hierarchies it names. Use class_get when you already know the class name.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {
          "query": {
            "description": "Keep classes whose name contains this text, ignoring case.",
            "type": "string"
          },
          "tag": {
            "description": "Keep classes whose package tag contains this text, ignoring case.",
            "type": "string"
          },
          "scope": {
            "type": "object",
            "properties": {
              "subclassesOf": {
                "items": {
                  "type": "string"
                },
                "description": "Descendants of these classes, excluding them.",
                "type": "array"
              },
              "packages": {
                "items": {
                  "type": "string"
                },
                "description": "Every class in these packages.",
                "type": "array"
              },
              "hierarchyOf": {
                "items": {
                  "type": "string"
                },
                "description": "These classes with their ancestors and descendants.",
                "type": "array"
              },
              "superclassesOf": {
                "items": {
                  "type": "string"
                },
                "description": "Ancestors of these classes, excluding them.",
                "type": "array"
              },
              "classes": {
                "items": {
                  "type": "string"
                },
                "description": "These classes.",
                "type": "array"
              }
            },
            "description": "Where to search; entries add up. Omitted, the whole image.",
            "additionalProperties": false
          },
          "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "Index of the first result. A cut-short result gives the next offset.",
            "default": 0
          }
        },
        "type": "object"
      },
      "title": "Search Classes",
      "name": "class_search"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Change one class definition in one call. Its name, superclass, package, tag, comment and layout are replaced by value, its slots are patched. Every change is checked before the first is made, so a refused call changes nothing.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "tag": {
            "description": "Move the class to this tag inside its package.",
            "type": "string"
          },
          "force": {
            "default": false,
            "description": "Continue through refactoring warnings instead of stopping.",
            "type": "boolean"
          },
          "superclass": {
            "description": "Reparent the class under this superclass.",
            "type": "string"
          },
          "newName": {
            "description": "Rename the class to this name, updating every reference to it.",
            "type": "string"
          },
          "classSlots": {
            "type": "object",
            "properties": {
              "pushDown": {
                "items": {
                  "type": "string"
                },
                "description": "Slots to move down to every direct subclass.",
                "type": "array"
              },
              "add": {
                "items": {
                  "description": "Slot name or definition.",
                  "type": "string"
                },
                "description": "Slots to add, each a name or a definition such as title => ObservableSlot.",
                "type": "array"
              },
              "rename": {
                "description": "Slots to rename, as current name to new name. Values are migrated and references updated. Methods named after the slot are renamed with their senders across the image, their source kept.",
                "type": "object"
              },
              "remove": {
                "items": {
                  "type": "string"
                },
                "description": "Slots to remove.",
                "type": "array"
              },
              "pullUp": {
                "items": {
                  "type": "string"
                },
                "description": "Slots to move up into this class from the subclasses that define them.",
                "type": "array"
              }
            },
            "description": "Patch over the class-side slots.",
            "additionalProperties": false
          },
          "layout": {
            "description": "Layout class, a subclass of AbstractLayout such as VariableLayout.",
            "type": "string"
          },
          "name": {
            "description": "Name of the class to change.",
            "type": "string"
          },
          "comment": {
            "description": "Class comment; empty clears.",
            "type": "string"
          },
          "slots": {
            "type": "object",
            "properties": {
              "pushDown": {
                "items": {
                  "type": "string"
                },
                "description": "Slots to move down to every direct subclass.",
                "type": "array"
              },
              "add": {
                "items": {
                  "description": "Slot name or definition.",
                  "type": "string"
                },
                "description": "Slots to add, each a name or a definition such as title => ObservableSlot.",
                "type": "array"
              },
              "rename": {
                "description": "Slots to rename, as current name to new name. Values are migrated and references updated. Methods named after the slot are renamed with their senders across the image, their source kept.",
                "type": "object"
              },
              "remove": {
                "items": {
                  "type": "string"
                },
                "description": "Slots to remove.",
                "type": "array"
              },
              "pullUp": {
                "items": {
                  "type": "string"
                },
                "description": "Slots to move up into this class from the subclasses that define them.",
                "type": "array"
              }
            },
            "description": "Patch over the instance-side slots.",
            "additionalProperties": false
          },
          "traits": {
            "items": {
              "type": "string"
            },
            "description": "Traits the class uses, class side included; empty array clears.",
            "type": "array"
          },
          "package": {
            "description": "Move the class to this package. Give tag alone to retag it inside the package it is already in.",
            "type": "string"
          },
          "sharedVariables": {
            "items": {
              "type": "string"
            },
            "description": "Class variables; empty array clears.",
            "type": "array"
          },
          "sharedPools": {
            "items": {
              "type": "string"
            },
            "description": "Shared pools the class reads variables from; empty array clears.",
            "type": "array"
          }
        },
        "required": [
          "name"
        ],
        "additionalProperties": false
      },
      "title": "Update Class",
      "name": "class_update"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "Answer the debuggers open in the image, each with its exception and the frames nearest the stop, including what those frames hold. Nothing is attached or kept, so ask again for the current picture. Leave stepping, resuming and terminating a debugger to the person at it.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {
          "query": {
            "description": "Only answer debuggers whose name or exception contains this text. Left out, all of them are answered.",
            "type": "string"
          }
        },
        "type": "object"
      },
      "title": "Search Debuggers",
      "name": "debug_search"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Record what variables hold while an expression runs, without stopping it. Probes are removed before the call answers, so nothing is left installed and no debug session is created.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "timeoutSeconds": {
            "maximum": 600,
            "minimum": 1,
            "description": "Stop the expression after this many seconds; a limit longer than the client waits loses the answer.",
            "default": 50,
            "type": "integer"
          },
          "run": {
            "description": "Smalltalk to evaluate while the probes are installed.",
            "type": "string"
          },
          "variable": {
            "items": {
              "description": "One variable.",
              "type": "string"
            },
            "description": "A variable to record on every assignment to it. One of them, or several. Left out, the receiver is recorded when each method is entered.",
            "type": [
              "string",
              "array"
            ]
          },
          "method": {
            "items": {
              "description": "One method.",
              "type": "string"
            },
            "description": "A method to probe, as Class>>selector or Class class>>selector. One of them, or several.",
            "type": [
              "string",
              "array"
            ]
          }
        },
        "required": [
          "method",
          "run"
        ],
        "additionalProperties": false
      },
      "title": "Watch Values",
      "name": "debug_watch"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Apply change history entries, chosen by index, to the current image. Applying an entry makes its change again: applying a method removal removes the method. The answer shows the source of each method it changed, before and after, and says why a selected entry changed nothing. Find the indexes with history_entry_list, which filters by class.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "directoryPath": {
            "description": "Directory holding the .ombu files. Defaults to this image's own history directory.",
            "type": "string"
          },
          "historyFile": {
            "description": "One .ombu file in that directory, named as history_file_list prints it. Defaults to the session in progress.",
            "type": "string"
          },
          "indexes": {
            "items": {
              "description": "Entry index.",
              "type": "integer"
            },
            "description": "The entries to act on, by the one-based index history_entry_list prints.",
            "type": "array"
          }
        },
        "required": [
          "indexes"
        ],
        "additionalProperties": false
      },
      "title": "Apply Change History Entries",
      "name": "history_entry_apply"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "List granular entries from the current Pharo image change history or a selected .ombu file, all of them or every change to one class. Use history_file_list to locate files, and history_entry_apply or history_entry_revert, which take the indexes listed here, only to recover changes.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {
          "class": {
            "description": "List only the entries that change this class, named exactly: its definition, its comment, and its methods on either side.",
            "type": "string"
          },
          "newestFirst": {
            "default": false,
            "description": "List the most recent entries first.",
            "type": "boolean"
          },
          "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "Index of the first result. A cut-short result gives the next offset.",
            "default": 0
          },
          "codeChangesOnly": {
            "default": false,
            "description": "Leave out everything that is not a class or method change.",
            "type": "boolean"
          },
          "directoryPath": {
            "description": "Directory holding the .ombu files. Defaults to this image's own history directory.",
            "type": "string"
          },
          "historyFile": {
            "description": "One .ombu file in that directory, named as history_file_list prints it. Defaults to the session in progress.",
            "type": "string"
          }
        },
        "type": "object"
      },
      "title": "List Change History Entries",
      "name": "history_entry_list"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Revert change history entries, chosen by index, from the current image. Reverting an entry undoes its change: reverting a method removal restores the method, and reverting an addition removes it. The answer shows the source of each method it changed, before and after, and says why a selected entry changed nothing. Find the indexes with history_entry_list, which filters by class.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "directoryPath": {
            "description": "Directory holding the .ombu files. Defaults to this image's own history directory.",
            "type": "string"
          },
          "historyFile": {
            "description": "One .ombu file in that directory, named as history_file_list prints it. Defaults to the session in progress.",
            "type": "string"
          },
          "indexes": {
            "items": {
              "description": "Entry index.",
              "type": "integer"
            },
            "description": "The entries to act on, by the one-based index history_entry_list prints.",
            "type": "array"
          }
        },
        "required": [
          "indexes"
        ],
        "additionalProperties": false
      },
      "title": "Revert Change History Entries",
      "name": "history_entry_revert"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "List Pharo image change history .ombu files. Use history_entry_list to inspect entries.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {
          "directoryPath": {
            "description": "Directory holding the .ombu files. Defaults to this image's own history directory.",
            "type": "string"
          },
          "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "Index of the first result. A cut-short result gives the next offset.",
            "default": 0
          }
        },
        "type": "object"
      },
      "title": "List Change History Files",
      "name": "history_file_list"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "List what earlier sessions changed since the image was last saved and the image lacks, as a crash or a stop without saving leaves it: the last change to each method, class and class comment, with what history_lost_change_restore installs for it.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {
          "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "Index of the first result. A cut-short result gives the next offset.",
            "default": 0
          }
        },
        "type": "object"
      },
      "title": "List Lost Changes",
      "name": "history_lost_change_list"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Restore what history_lost_change_list lists, all of it or the elements named, installing each source as it was recorded, and say what was restored and what could not be. A change the image has made since its save is refused unless forced.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {
          "force": {
            "default": false,
            "description": "Restore a change even where the image changed the element since its save, discarding that change, or where others need a load first.",
            "type": "boolean"
          },
          "elements": {
            "items": {
              "type": "string"
            },
            "description": "What to restore, as history_lost_change_list names it: Foo>>bar or Foo class>>bar for a method, Foo for its class definition and comment. Defaults to every lost change.",
            "type": [
              "string",
              "array"
            ]
          }
        },
        "type": "object"
      },
      "title": "Restore Lost Changes",
      "name": "history_lost_change_restore"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "Run Renraku critique rules over a scoped part of the Pharo image and return paginated hits grouped by rule. A rule method_rewrite can apply says so.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {
          "ruleClasses": {
            "items": {
              "type": "string"
            },
            "description": "Renraku rule class names to run, even if the image has them off. Omitted or empty, the rules Renraku would run.",
            "type": "array"
          },
          "scope": {
            "type": "object",
            "properties": {
              "subclassesOf": {
                "items": {
                  "type": "string"
                },
                "description": "Descendants of these classes, excluding them.",
                "type": "array"
              },
              "packages": {
                "items": {
                  "type": "string"
                },
                "description": "Every class in these packages.",
                "type": "array"
              },
              "hierarchyOf": {
                "items": {
                  "type": "string"
                },
                "description": "These classes with their ancestors and descendants.",
                "type": "array"
              },
              "superclassesOf": {
                "items": {
                  "type": "string"
                },
                "description": "Ancestors of these classes, excluding them.",
                "type": "array"
              },
              "classes": {
                "items": {
                  "type": "string"
                },
                "description": "These classes.",
                "type": "array"
              },
              "methods": {
                "items": {
                  "type": "string"
                },
                "description": "These methods, as Class>>selector, without the rules on their classes.",
                "type": "array"
              },
              "side": {
                "type": "string",
                "enum": [
                  "instance",
                  "class",
                  "both"
                ],
                "description": "Which sides of the selected classes to sweep.",
                "default": "both"
              }
            },
            "description": "Where to search; entries add up. Omitted, the whole image.",
            "additionalProperties": false
          },
          "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "Index of the first result. A cut-short result gives the next offset.",
            "default": 0
          }
        },
        "type": "object"
      },
      "title": "Run Critiques",
      "name": "critique_run"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Add or replace methods in a class from their full source, selector line included.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "source": {
            "items": {
              "type": "string"
            },
            "description": "Full method source, selector line included, or several for the same class. When protocol is omitted, a line { #category : 'name' } above a source gives that method its own protocol.",
            "type": [
              "string",
              "array"
            ]
          },
          "class": {
            "description": "The class to compile into.",
            "type": "string"
          },
          "force": {
            "default": false,
            "description": "Continue through refactoring warnings instead of stopping, and override a method the class gets from a trait.",
            "type": "boolean"
          },
          "format": {
            "default": true,
            "description": "Reformat each method with its package's formatter. False keeps the source as written, only trimming the whitespace it begins and ends with.",
            "type": "boolean"
          },
          "side": {
            "type": "string",
            "enum": [
              "instance",
              "class"
            ],
            "description": "Which side to compile into.",
            "default": "instance"
          },
          "protocol": {
            "description": "Protocol for every method of the call. When omitted, a source's category line gives its protocol, else a replaced method keeps its own. Extension methods take *Package-Name.",
            "type": "string"
          }
        },
        "required": [
          "class",
          "source"
        ],
        "additionalProperties": false
      },
      "title": "Compile Method",
      "name": "method_compile"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "Get the source of a method by its class and selector, or of several methods of that class.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "includeVariableDetails": {
            "default": false,
            "description": "Also report, for every variable the method reads or writes, where it is defined and how often it is used.",
            "type": "boolean"
          },
          "selector": {
            "items": {
              "type": "string"
            },
            "description": "The method's selector, or several of that class.",
            "type": [
              "string",
              "array"
            ]
          },
          "class": {
            "description": "The class to look the method up in.",
            "type": "string"
          },
          "side": {
            "type": "string",
            "enum": [
              "instance",
              "class"
            ],
            "description": "Which side the method is on.",
            "default": "instance"
          }
        },
        "required": [
          "selector"
        ],
        "additionalProperties": false
      },
      "title": "Get Method",
      "name": "method_get"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "Find senders and implementors of a selector, or methods referring to a class or variable.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "kind": {
            "enum": [
              "implementors",
              "senders",
              "class",
              "variable"
            ],
            "description": "Read query as this kind of thing, instead of deciding from its spelling.",
            "type": "string"
          },
          "scope": {
            "type": "object",
            "properties": {
              "subclassesOf": {
                "items": {
                  "type": "string"
                },
                "description": "Descendants of these classes, excluding them.",
                "type": "array"
              },
              "packages": {
                "items": {
                  "type": "string"
                },
                "description": "Every class in these packages.",
                "type": "array"
              },
              "hierarchyOf": {
                "items": {
                  "type": "string"
                },
                "description": "These classes with their ancestors and descendants.",
                "type": "array"
              },
              "superclassesOf": {
                "items": {
                  "type": "string"
                },
                "description": "Ancestors of these classes, excluding them.",
                "type": "array"
              },
              "classes": {
                "items": {
                  "type": "string"
                },
                "description": "These classes.",
                "type": "array"
              },
              "side": {
                "type": "string",
                "enum": [
                  "instance",
                  "class",
                  "both"
                ],
                "description": "Which sides of the selected classes to sweep.",
                "default": "both"
              }
            },
            "description": "Where to search; entries add up. Omitted, the whole image.",
            "additionalProperties": false
          },
          "query": {
            "description": "Selector, class name or variable name.",
            "type": "string"
          },
          "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "Index of the first result. A cut-short result gives the next offset.",
            "default": 0
          }
        },
        "required": [
          "query"
        ],
        "additionalProperties": false
      },
      "title": "Search Method References",
      "name": "method_reference_search"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Remove methods from one class. Senders do not stop it; the answer warns of sends it leaves without a method.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "selector": {
            "items": {
              "type": "string"
            },
            "description": "The selector to remove, or several removed together as one change.",
            "type": [
              "string",
              "array"
            ]
          },
          "class": {
            "description": "The class to remove the methods from.",
            "type": "string"
          },
          "side": {
            "type": "string",
            "enum": [
              "instance",
              "class"
            ],
            "description": "Which side to remove from.",
            "default": "instance"
          }
        },
        "required": [
          "class",
          "selector"
        ],
        "additionalProperties": false
      },
      "title": "Remove Methods",
      "name": "method_remove"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Put a method back as it was before its last change, or as a version method_version_list lists. A removed method comes back. The recorded source is installed as it is.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "version": {
            "minimum": 1,
            "description": "The version to install, as method_version_list numbers it. Omitted, the method goes back to how it was before its last change.",
            "type": "integer"
          },
          "selector": {
            "items": {
              "type": "string"
            },
            "description": "The method's selector, or several of that class.",
            "type": [
              "string",
              "array"
            ]
          },
          "class": {
            "description": "The class the method is in, or was in.",
            "type": "string"
          },
          "side": {
            "type": "string",
            "enum": [
              "instance",
              "class"
            ],
            "description": "Which side the method is on.",
            "default": "instance"
          }
        },
        "required": [
          "class",
          "selector"
        ],
        "additionalProperties": false
      },
      "title": "Restore Method",
      "name": "method_restore"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Preview or apply Smalltalk AST pattern rewrites within scoped methods. Write the patterns, or name rewrite rule classes whose patterns to apply. Smalltalk AST pattern syntax, not regex.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "ruleClasses": {
            "items": {
              "description": "One rule class name.",
              "type": "string"
            },
            "description": "Rewrite rules to apply, subclasses of ReNodeRewriteRule.",
            "type": "array"
          },
          "scope": {
            "type": "object",
            "properties": {
              "subclassesOf": {
                "items": {
                  "type": "string"
                },
                "description": "Descendants of these classes, excluding them.",
                "type": "array"
              },
              "packages": {
                "items": {
                  "type": "string"
                },
                "description": "Every class in these packages.",
                "type": "array"
              },
              "hierarchyOf": {
                "items": {
                  "type": "string"
                },
                "description": "These classes with their ancestors and descendants.",
                "type": "array"
              },
              "superclassesOf": {
                "items": {
                  "type": "string"
                },
                "description": "Ancestors of these classes, excluding them.",
                "type": "array"
              },
              "classes": {
                "items": {
                  "type": "string"
                },
                "description": "These classes.",
                "type": "array"
              },
              "side": {
                "type": "string",
                "enum": [
                  "instance",
                  "class",
                  "both"
                ],
                "description": "Which sides of the selected classes to sweep.",
                "default": "both"
              }
            },
            "description": "What to rewrite. Give several entries and everything any of them selects is covered. Required: there is no rewriting the whole image.",
            "additionalProperties": false
          },
          "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "Index of the first result. A cut-short result gives the next offset.",
            "default": 0
          },
          "confirm": {
            "default": false,
            "description": "False previews; true performs.",
            "type": "boolean"
          },
          "rules": {
            "items": {
              "description": "Rewrite rule.",
              "required": [
                "match",
                "replacement"
              ],
              "additionalProperties": false,
              "type": "object",
              "properties": {
                "replacement": {
                  "minLength": 1,
                  "description": "Pattern the matched code becomes. Reuse the metavariable names from match.",
                  "type": "string"
                },
                "name": {
                  "description": "Name for this rule in the results.",
                  "type": "string"
                },
                "isForMethod": {
                  "default": false,
                  "description": "Match the whole method rather than an expression inside it.",
                  "type": "boolean"
                },
                "match": {
                  "minLength": 1,
                  "description": "Pattern the code must match. Metavariables start with a backquote: `x matches a variable, `@x any expression.",
                  "type": "string"
                }
              }
            },
            "description": "The patterns to rewrite with, each a match pattern and what it becomes. They are applied in order, then again to what they produced until nothing more matches.",
            "minItems": 1,
            "type": "array"
          }
        },
        "required": [
          "scope"
        ],
        "additionalProperties": false
      },
      "title": "Rewrite Methods",
      "name": "method_rewrite"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "List methods by class, package, selector or protocol; method_source_search finds text, method_reference_search senders.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {
          "query": {
            "description": "Keep methods whose selector contains this text. Case matters.",
            "type": "string"
          },
          "scope": {
            "type": "object",
            "properties": {
              "subclassesOf": {
                "items": {
                  "type": "string"
                },
                "description": "Descendants of these classes, excluding them.",
                "type": "array"
              },
              "packages": {
                "items": {
                  "type": "string"
                },
                "description": "Every class in these packages.",
                "type": "array"
              },
              "hierarchyOf": {
                "items": {
                  "type": "string"
                },
                "description": "These classes with their ancestors and descendants.",
                "type": "array"
              },
              "superclassesOf": {
                "items": {
                  "type": "string"
                },
                "description": "Ancestors of these classes, excluding them.",
                "type": "array"
              },
              "classes": {
                "items": {
                  "type": "string"
                },
                "description": "These classes.",
                "type": "array"
              },
              "side": {
                "type": "string",
                "enum": [
                  "instance",
                  "class",
                  "both"
                ],
                "description": "Which sides of the selected classes to sweep.",
                "default": "both"
              }
            },
            "description": "Where to search; entries add up. Omitted, the whole image.",
            "additionalProperties": false
          },
          "protocol": {
            "description": "Keep methods whose protocol contains this text. Case matters.",
            "type": "string"
          },
          "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "Index of the first result. A cut-short result gives the next offset.",
            "default": 0
          }
        },
        "type": "object"
      },
      "title": "Search Methods",
      "name": "method_search"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "Find methods by text or regex in their source.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "query": {
            "description": "Text to find in method source. Case matters.",
            "type": "string"
          },
          "scope": {
            "type": "object",
            "properties": {
              "subclassesOf": {
                "items": {
                  "type": "string"
                },
                "description": "Descendants of these classes, excluding them.",
                "type": "array"
              },
              "packages": {
                "items": {
                  "type": "string"
                },
                "description": "Every class in these packages.",
                "type": "array"
              },
              "hierarchyOf": {
                "items": {
                  "type": "string"
                },
                "description": "These classes with their ancestors and descendants.",
                "type": "array"
              },
              "superclassesOf": {
                "items": {
                  "type": "string"
                },
                "description": "Ancestors of these classes, excluding them.",
                "type": "array"
              },
              "classes": {
                "items": {
                  "type": "string"
                },
                "description": "These classes.",
                "type": "array"
              },
              "side": {
                "type": "string",
                "enum": [
                  "instance",
                  "class",
                  "both"
                ],
                "description": "Which sides of the selected classes to sweep.",
                "default": "both"
              }
            },
            "description": "Where to search; entries add up. Omitted, the whole image.",
            "additionalProperties": false
          },
          "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "Index of the first result. A cut-short result gives the next offset.",
            "default": 0
          },
          "queryMode": {
            "type": "string",
            "enum": [
              "substring",
              "regex"
            ],
            "description": "Match query as a substring or as a regular expression. In substring mode, blanks match any blanks, line breaks included.",
            "default": "substring"
          }
        },
        "required": [
          "query"
        ],
        "additionalProperties": false
      },
      "title": "Search Method Source",
      "name": "method_source_search"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Change one method: its protocol, its selector, its formatting, or several in one call. A selector change is classified by arity, so the same argument renames, adds or removes arguments, and senders are updated. format: true alone formats the method as it is.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "format": {
            "default": true,
            "description": "Reformat the method with its package's formatter. True formats it as it is, alone or after a protocol change. A selector change reformats it unless format is false, which keeps its source as written but for its selector line. Senders are left as Pharo's refactoring writes them either way: a rename that keeps the keywords in their order changes only the send; reordering, adding or removing arguments reformats each sender.",
            "type": "boolean"
          },
          "scope": {
            "type": "object",
            "properties": {
              "classes": {
                "items": {
                  "type": "string"
                },
                "description": "These classes.",
                "type": "array"
              },
              "packages": {
                "items": {
                  "type": "string"
                },
                "description": "Every class in these packages.",
                "type": "array"
              },
              "hierarchyOf": {
                "items": {
                  "type": "string"
                },
                "description": "These classes with their ancestors and descendants.",
                "type": "array"
              }
            },
            "description": "Where a selector change renames the method's implementors and rewrites its senders; entries add up. Omitted, every implementor and sender of the selector in the image.",
            "additionalProperties": false
          },
          "class": {
            "description": "The class defining the method.",
            "type": "string"
          },
          "newSelector": {
            "description": "Rename the method to this selector, updating its senders. Its arity says whether arguments are added or removed. Each argument goes with its keyword, so the same keywords in another order reorder the arguments; a new keyword takes the first argument no kept keyword holds, or adds one, which senders pass as nil.",
            "type": "string"
          },
          "force": {
            "default": false,
            "description": "Continue through refactoring warnings instead of stopping.",
            "type": "boolean"
          },
          "arguments": {
            "items": {
              "description": "Argument name.",
              "type": "string"
            },
            "description": "Names of the new selector's arguments, in order: required when it adds arguments, and renaming the kept ones otherwise.",
            "type": "array"
          },
          "side": {
            "type": "string",
            "enum": [
              "instance",
              "class"
            ],
            "description": "Which side the method is on.",
            "default": "instance"
          },
          "selector": {
            "description": "The method selector to update.",
            "type": "string"
          },
          "protocol": {
            "description": "Refile the method under this protocol. For an extension method, name an extension protocol such as *Package-Name.",
            "type": "string"
          }
        },
        "required": [
          "class",
          "selector"
        ],
        "additionalProperties": false
      },
      "title": "Update Method",
      "name": "method_update"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "List the versions of a method that the change history records, newest first, with their sources. A removed method is listed too. method_restore installs one.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "selector": {
            "items": {
              "type": "string"
            },
            "description": "The method's selector, or several of that class.",
            "type": [
              "string",
              "array"
            ]
          },
          "class": {
            "description": "The class the method is in, or was in.",
            "type": "string"
          },
          "side": {
            "type": "string",
            "enum": [
              "instance",
              "class"
            ],
            "description": "Which side the method is on.",
            "default": "instance"
          }
        },
        "required": [
          "class",
          "selector"
        ],
        "additionalProperties": false
      },
      "title": "List Method Versions",
      "name": "method_version_list"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "Search packages by name, project, or tag.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {
          "project": {
            "description": "Keep packages whose owning project contains this text, ignoring case.",
            "type": "string"
          },
          "tag": {
            "description": "Keep packages carrying a tag that contains this text, ignoring case.",
            "type": "string"
          },
          "query": {
            "description": "Keep packages whose name contains this text, ignoring case.",
            "type": "string"
          },
          "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "Index of the first result. A cut-short result gives the next offset.",
            "default": 0
          }
        },
        "type": "object"
      },
      "title": "Search Packages",
      "name": "package_search"
    },
    {
      "annotations": {
        "destructiveHint": false
      },
      "description": "Register an existing Git checkout and every package it holds, without creating repository files.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "subdirectory": {
            "description": "Directory inside the checkout holding the package sources, such as src. Defaults to the one its .project names, committed or not.",
            "type": "string"
          },
          "packages": {
            "items": {
              "type": "string"
            },
            "description": "Names of new packages to register besides those the checkout holds, which are all registered.",
            "type": "array"
          },
          "location": {
            "description": "Absolute path of the existing Git checkout to register.",
            "type": "string"
          },
          "repository": {
            "description": "Repository name to register in the image.",
            "type": "string"
          }
        },
        "required": [
          "repository",
          "location"
        ],
        "additionalProperties": false
      },
      "title": "Attach Repository",
      "name": "repository_attach"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Discard all current changes in one registered Iceberg repository working copy. Use only when abandoning local changes.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "location": {
            "description": "Checkout path, to tell apart repositories registered under the same name.",
            "type": "string"
          },
          "repository": {
            "description": "Registered repository name.",
            "type": "string"
          }
        },
        "required": [
          "repository"
        ],
        "additionalProperties": false
      },
      "title": "Discard Repository Changes",
      "name": "repository_change_discard"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "List what a registered repository has changed, on both sides and without writing anything. It names the packages that an export would change, the files git sees changed in the checkout, and the packages whose files hold other code that an export would leave. Ask it before saying work is uncommitted: the user may have committed through Iceberg.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "location": {
            "description": "Checkout path, to tell apart repositories registered under the same name.",
            "type": "string"
          },
          "repository": {
            "description": "Registered repository name.",
            "type": "string"
          }
        },
        "required": [
          "repository"
        ],
        "additionalProperties": false
      },
      "title": "List Repository Changes",
      "name": "repository_change_list"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Write the packages of a registered repository to its checkout as repository_export does, then stage and commit every change git sees there with the given message.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "message": {
            "description": "Commit message for the repository commit.",
            "type": "string"
          },
          "location": {
            "description": "Checkout path, to tell apart repositories registered under the same name.",
            "type": "string"
          },
          "repository": {
            "description": "Registered repository name.",
            "type": "string"
          }
        },
        "required": [
          "repository",
          "message"
        ],
        "additionalProperties": false
      },
      "title": "Commit Repository",
      "name": "repository_commit"
    },
    {
      "annotations": {
        "destructiveHint": false
      },
      "description": "Start a Git repository with no history at a location that does not exist yet or holds no file, register it, and give it packages from the image. An existing checkout is registered with repository_attach. Without a location, the repository goes in Iceberg's own directory of repositories, under its name.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "subdirectory": {
            "description": "Directory inside the repository for the package sources, such as src. Defaults to its root.",
            "type": "string"
          },
          "packages": {
            "items": {
              "type": "string"
            },
            "description": "Packages of the image the repository holds.",
            "type": "array"
          },
          "location": {
            "description": "Absolute path of the new repository: a directory that does not exist yet, one that holds no file, or a Git repository with no commit.",
            "type": "string"
          },
          "repository": {
            "description": "Repository name for the new repository.",
            "type": "string"
          }
        },
        "required": [
          "repository"
        ],
        "additionalProperties": false
      },
      "title": "Create Repository",
      "name": "repository_create"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Write the packages of a registered repository to its checkout, in the format the checkout declares. It names the files written. Nothing is staged or committed.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "location": {
            "description": "Checkout path, to tell apart repositories registered under the same name.",
            "type": "string"
          },
          "repository": {
            "description": "Registered repository name.",
            "type": "string"
          }
        },
        "required": [
          "repository"
        ],
        "additionalProperties": false
      },
      "title": "Export Repository",
      "name": "repository_export"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Align the image working-copy reference with the repository HEAD commit.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "branch": {
            "description": "Branch the repository is expected to be on. The call fails if it is on another; it never switches branch.",
            "type": "string"
          },
          "location": {
            "description": "Checkout path, to tell apart repositories registered under the same name.",
            "type": "string"
          },
          "repository": {
            "description": "Registered repository name.",
            "type": "string"
          }
        },
        "required": [
          "repository"
        ],
        "additionalProperties": false
      },
      "title": "Adopt Repository Head",
      "name": "repository_head_adopt"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "Assert what the image believes about a registered repository, without writing files. Give at least one expectation beside the repository reference: location, branch, subdirectory, packages, modifiedPackages or isModified. The call fails when one of them does not hold.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "isModified": {
            "description": "Assert whether Iceberg marks packages modified: the image differs from the commit it refers to, not from the files.",
            "type": "boolean"
          },
          "branch": {
            "description": "Branch the repository is expected to be on. The call fails if it is on another; it never switches branch.",
            "type": "string"
          },
          "repository": {
            "description": "Registered repository name.",
            "type": "string"
          },
          "subdirectory": {
            "description": "Directory inside the checkout holding the package sources, such as src.",
            "type": "string"
          },
          "packages": {
            "items": {
              "type": "string"
            },
            "description": "Assert the repository manages exactly these packages.",
            "type": "array"
          },
          "modifiedPackages": {
            "items": {
              "type": "string"
            },
            "description": "Assert exactly these managed packages are marked modified: the image differs from the commit it refers to.",
            "type": "array"
          },
          "location": {
            "description": "Checkout path, to tell apart repositories registered under the same name.",
            "type": "string"
          }
        },
        "required": [
          "repository"
        ],
        "additionalProperties": false
      },
      "title": "Verify Repository Identity",
      "name": "repository_identity_verify"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Load the packages this image has from the repository files on disk, replacing image-side changes, and align the image with the repository HEAD. Use after switching branch, pulling or any other checkout change made outside the image.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "location": {
            "description": "Checkout path, to tell apart repositories registered under the same name.",
            "type": "string"
          },
          "repository": {
            "description": "Registered repository name.",
            "type": "string"
          }
        },
        "required": [
          "repository"
        ],
        "additionalProperties": false
      },
      "title": "Reload Repository",
      "name": "repository_reload"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "Search the registered repositories; the arguments narrow the list.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {
          "class": {
            "description": "Keep repositories whose managed packages hold a class whose name contains this text, ignoring case.",
            "type": "string"
          },
          "package": {
            "description": "Keep repositories managing a package whose name contains this text, ignoring case.",
            "type": "string"
          },
          "isModified": {
            "description": "Keep only repositories with packages Iceberg marks modified, or only those without: the image differs from the commit it refers to. repository_change_list compares with the files.",
            "type": "boolean"
          },
          "subdirectory": {
            "description": "Keep repositories whose source subdirectory contains this text, ignoring case.",
            "type": "string"
          },
          "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "Index of the first result. A cut-short result gives the next offset.",
            "default": 0
          },
          "query": {
            "description": "Keep repositories whose name contains this text, ignoring case.",
            "type": "string"
          },
          "location": {
            "description": "Keep repositories whose checkout path contains this text, ignoring case.",
            "type": "string"
          }
        },
        "type": "object"
      },
      "title": "Search Repositories",
      "name": "repository_search"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Change image-side repository subdirectory or package membership without writing packages to files.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "repository": {
            "description": "Registered repository name.",
            "type": "string"
          },
          "subdirectory": {
            "description": "Set the repository source subdirectory in the image.",
            "type": "string"
          },
          "removePackages": {
            "items": {
              "description": "A package name to remove.",
              "type": "string"
            },
            "description": "Package names to remove from repository membership without unloading packages from the image.",
            "type": "array"
          },
          "addPackages": {
            "items": {
              "description": "A package name to add.",
              "type": "string"
            },
            "description": "Package names to add to the repository working copy without writing packages to files.",
            "type": "array"
          },
          "location": {
            "description": "Checkout path, to tell apart repositories registered under the same name.",
            "type": "string"
          }
        },
        "required": [
          "repository"
        ],
        "additionalProperties": false
      },
      "title": "Update Repository",
      "name": "repository_update"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "The escape hatch: run arbitrary Smalltalk code when no tool fits; search the tools for one first. Returns result and Transcript. Compile methods with method_compile, not compile:, which keeps the LF line endings of source read from a file.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "timeoutSeconds": {
            "maximum": 600,
            "minimum": 1,
            "description": "Stop the code after this many seconds; a limit longer than the client waits loses the answer. Fork longer work so that it writes its result, or its error, to a file: an error no one handles quits a headless image.",
            "default": 50,
            "type": "integer"
          },
          "code": {
            "description": "Smalltalk code to run. As in a Playground, a lowercase name it assigns without declaring is a variable of this call.",
            "type": "string"
          }
        },
        "required": [
          "code"
        ],
        "additionalProperties": false
      },
      "title": "Evaluate Code",
      "name": "evaluate"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Run Smalltalk code under a sampling profiler and answer where its time goes: the frame every sample went through, each method's share of the samples below it, what it calls included, and each method's own share; and how many bytes a run allocates.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "runs": {
            "minimum": 1,
            "description": "Run the code this many times, every run sampled. Left out, it runs twice unsampled, to warm up and to count the bytes a warm run allocates, then again and again for about two seconds.",
            "type": "integer"
          },
          "timeoutSeconds": {
            "maximum": 600,
            "minimum": 1,
            "description": "Stop the code after this many seconds; a limit longer than the client waits loses the answer. Fork longer work so that it writes its result, or its error, to a file: an error no one handles quits a headless image.",
            "default": 50,
            "type": "integer"
          },
          "code": {
            "description": "Smalltalk code to profile. As in a Playground, a lowercase name it assigns without declaring is a variable of this call.",
            "type": "string"
          }
        },
        "required": [
          "code"
        ],
        "additionalProperties": false
      },
      "title": "Run Profile",
      "name": "profile_run"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Save the image in place and keep it running, so that it starts again as it is now. Until a save, every change lives only in the running image. Answers how long the save took.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {},
        "type": "object"
      },
      "title": "Save Image",
      "name": "save"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Run SUnit tests and measure method and sequence coverage within coverage.scope. Report test issues, uncovered and partially executed methods, and partial coverage when the run times out.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "packages": {
            "items": {
              "type": "string"
            },
            "description": "Run every test class in these packages.",
            "type": "array"
          },
          "classes": {
            "items": {
              "type": "string"
            },
            "description": "Run these test classes.",
            "type": "array"
          },
          "coverage": {
            "description": "Measure method entry and sequence entry in this explicit scope; the percentage is sequence coverage, not line or branch coverage.",
            "required": [
              "scope"
            ],
            "additionalProperties": false,
            "type": "object",
            "properties": {
              "includeCoveredMethods": {
                "default": false,
                "description": "Also list executed methods.",
                "type": "boolean"
              },
              "scope": {
                "type": "object",
                "properties": {
                  "subclassesOf": {
                    "items": {
                      "type": "string"
                    },
                    "description": "Descendants of these classes, excluding them.",
                    "type": "array"
                  },
                  "packages": {
                    "items": {
                      "type": "string"
                    },
                    "description": "Every class in these packages.",
                    "type": "array"
                  },
                  "hierarchyOf": {
                    "items": {
                      "type": "string"
                    },
                    "description": "These classes with their ancestors and descendants.",
                    "type": "array"
                  },
                  "superclassesOf": {
                    "items": {
                      "type": "string"
                    },
                    "description": "Ancestors of these classes, excluding them.",
                    "type": "array"
                  },
                  "classes": {
                    "items": {
                      "type": "string"
                    },
                    "description": "These classes.",
                    "type": "array"
                  },
                  "side": {
                    "type": "string",
                    "enum": [
                      "instance",
                      "class",
                      "both"
                    ],
                    "description": "Which sides of the selected classes to sweep.",
                    "default": "both"
                  }
                },
                "description": "Methods to measure, naming at least one package, class or hierarchy. Test classes, abstract methods, methods with the <ignoreForCoverage> pragma, and the methods of Pharo's Kernel, Collections, Reflectivity, AST packages, which coverage runs through, are left out.",
                "additionalProperties": false
              },
              "methodLimit": {
                "type": "integer",
                "minimum": 0,
                "description": "Maximum entries per method list; 0 returns counts only.",
                "default": 50
              }
            }
          },
          "methods": {
            "items": {
              "type": "string"
            },
            "description": "Run these test methods, as Class>>selector.",
            "type": "array"
          },
          "timeoutSeconds": {
            "type": "integer",
            "minimum": 0,
            "description": "Give up after this many seconds, hundreds for a long run, and report what ran by then. 0 answers at once.",
            "default": 90
          }
        },
        "required": [
          "coverage"
        ],
        "additionalProperties": false
      },
      "title": "Run Test Coverage",
      "name": "test_coverage_run"
    },
    {
      "annotations": {
        "destructiveHint": true
      },
      "description": "Run SUnit tests by package, class or Class>>selector, and report failures and errors.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {
          "classes": {
            "items": {
              "type": "string"
            },
            "description": "Run these test classes.",
            "type": "array"
          },
          "packages": {
            "items": {
              "type": "string"
            },
            "description": "Run every test class in these packages.",
            "type": "array"
          },
          "timeoutSeconds": {
            "type": "integer",
            "minimum": 0,
            "description": "Give up after this many seconds, hundreds for a long run, and report what ran by then. 0 answers at once.",
            "default": 90
          },
          "methods": {
            "items": {
              "type": "string"
            },
            "description": "Run these test methods, as Class>>selector.",
            "type": "array"
          }
        },
        "type": "object"
      },
      "title": "Run Tests",
      "name": "test_run"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "Capture the Morphic world, or one open window named by its title, and return it as MCP image content. One window costs a fraction of the whole screen.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {
          "window": {
            "description": "Title of an open window. Omit it for the whole world.",
            "type": "string"
          }
        },
        "type": "object"
      },
      "title": "Capture Screen",
      "name": "screen_capture"
    },
    {
      "annotations": {
        "readOnlyHint": true
      },
      "description": "Answer what is on screen as a tree: the open windows, or one window named by its title with the Spec presenters or morphs inside it. Text a caller can search and assert on, for a fraction of what a screenshot costs.",
      "inputSchema": {
        "additionalProperties": false,
        "properties": {
          "depth": {
            "maximum": 10,
            "minimum": 0,
            "description": "How deep to walk what the target contains.",
            "default": 3,
            "type": "integer"
          },
          "window": {
            "description": "Title of an open window. Omit it for the whole world.",
            "type": "string"
          }
        },
        "type": "object"
      },
      "title": "Read Screen",
      "name": "screen_read"
    }
  ]
};
