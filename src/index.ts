export interface TextSpan {
  start: number;
  length: number;
}

/** Indicates how a statement ends. */
enum StatementFinishState {
  /** Ends with a delimiter. */
  Complete,

  /** Ends with an open comment (multiline or single line w/o following new line). */
  OpenComment,

  /** A string (single, double or backtick quoted) wasn't closed. */
  OpenString,

  /** The delimiter is missing. */
  NoDelimiter,

  /** The statement changes the delimiter. */
  DelimiterChange,
}

interface StatementSpan {
  /**
   * The delimiter with which this statement ended or `undefined` if no delimiter was found.
   */
  delimiter?: string;

  /** Start and length of the entire statement, including leading whitespaces/comments. */
  span: TextSpan;

  /** An alternative start offset, for the first non-whitespace/non-comment character. */
  contentStart: number;

  /** The offset where non-whitespace content starts. */
  state: StatementFinishState;
}

const delimiterKeyword = /delimiter /i;

/**
 * Takes a block of SQL text and splits it into individual statements, by determining start position,
 * length and current delimiter for each. It is assumed the line break is a simple \n.
 * Note: the length includes anything up to (and including) the delimiter position.
 *
 * @param sql The SQL to split.
 * @param delimiter The initial delimiter to use.
 * @param serverVersion The version of MySQL to control the parsing process.
 * @returns A list of statement ranges.
 */
export function determineStatementRanges(
  sql: string,
  delimiter: string,
): StatementSpan[] {
  const result: StatementSpan[] = [];
  if (sql.length === 0) {
    return result;
  }

  /** Start of the current statement. */
  let start = 0;
  /** Tracks the current content position in the current token. */
  let head = start;
  let tail = head;
  const end = head + sql.length;

  /** Set when anything else but comments were found for the current statement. */
  let haveContent = false;

  /**
   * Checks the current tail position if that touches a delimiter.
   * If that's the case then the current statement
   * is finished and a new one starts.
   *
   * @returns `true` if a delimiter was found, otherwise false.
   */
  function checkDelimiter(): boolean {
    if (sql[tail] !== delimiter[0]) {
      return false;
    }

    // Found possible start of the delimiter. Check if it really is.
    if (delimiter.length === 1) {
      // Most common case.
      tail++;
      result.push({
        delimiter,
        span: { start, length: tail - start },
        contentStart: haveContent ? head : start,
        state: StatementFinishState.Complete,
      });

      resetPositions();

      return true;
    }

    // Multi character delimiter?
    const candidate = sql.substring(tail, tail + delimiter.length);
    if (candidate === delimiter) {
      // Multi char delimiter is complete. Tail still points to the start of the delimiter.
      tail += delimiter.length;
      result.push({
        delimiter,
        span: { start, length: tail - start },
        contentStart: haveContent ? head : start,
        state: StatementFinishState.Complete,
      });

      resetPositions();

      return true;
    }

    return false;

    function resetPositions() {
      head = tail;
      start = head;
      haveContent = false;
    }
  }

  /**
   * Strings Comments and Delimiter switch case handler
   */
  function handleStringsCommentsAndDelimiter(): void {
    function skipToEndOfLine(): void {
      while (tail < end && sql[tail] !== "\n") {
        tail++;
      }
    }

    switch (sql[tail]) {
      case "/": {
        // Possible multi line comment or hidden (conditional) command.
        if (sql[tail + 1] === "*") {
          if (sql[tail + 2] === "!") {
            // Hidden command.
            if (!haveContent) {
              haveContent = true;
              head = tail;
            }
            tail++;
          }
          tail += 2;

          while (true) {
            while (tail < end && sql[tail] !== "*") {
              tail++;
            }

            if (tail === end) {
              // Unfinished multiline comment.
              result.push({
                delimiter,
                span: { start, length: tail - start },
                contentStart: haveContent ? head : start,
                state: StatementFinishState.OpenComment,
              });
              start = tail;
              head = tail;

              break;
            }

            if (sql[++tail] === "/") {
              tail++; // Skip the slash too.
              break;
            }
          }

          if (!haveContent) {
            head = tail; // Skip over the comment.
          }
        } else {
          ++tail;
          haveContent = true;
        }

        break;
      }

      case "-": {
        // Possible single line comment.
        const temp = tail + 2;
        if (
          sql[tail + 1] === "-" &&
          (sql[temp] === " " || sql[temp] === "\t" || sql[temp] === "\n")
        ) {
          tail += 2;
          skipToEndOfLine();

          if (tail === end) {
            // Unfinished single line comment.
            result.push({
              delimiter,
              span: { start, length: tail - start },
              contentStart: haveContent ? head : start,
              state: StatementFinishState.OpenComment,
            });
            start = tail;
            head = tail;

            break;
          }

          if (!haveContent) {
            head = tail;
          }
        } else {
          tail++;
          haveContent = true;
        }

        break;
      }

      case "#": {
        // MySQL single line comment.
        skipToEndOfLine();

        if (tail === end) {
          // Unfinished single line comment.
          result.push({
            delimiter,
            span: { start, length: tail - start },
            contentStart: haveContent ? head : start,
            state: StatementFinishState.OpenComment,
          });
          start = tail;
          head = tail;

          break;
        }

        if (!haveContent) {
          head = tail;
        }

        break;
      }

      case '"':
      case "'":
      case "`": {
        // Quoted string/id. Skip this in a local loop.
        haveContent = true;
        const quote = sql[tail++];
        while (tail < end && sql[tail] !== quote) {
          // Skip any escaped character too.
          if (sql[tail] === "\\") {
            ++tail;
          }
          ++tail;
        }

        if (sql[tail] === quote) {
          ++tail; // Skip trailing quote char if one was there.
        } else {
          // Unfinished single string.
          result.push({
            delimiter,
            span: { start, length: tail - start },
            contentStart: head,
            state: StatementFinishState.OpenString,
          });
          start = tail;
          head = tail;
        }

        break;
      }

      case "d":
      case "D": {
        // Possible start of the DELIMITER word. Also consider the mandatory space char.
        if (tail + 10 >= end) {
          if (!haveContent) {
            haveContent = true;
            head = tail;
          }
          ++tail;
          break; // Not enough input for that.
        }

        const candidate = sql.substring(tail, tail + 10);
        if (candidate.match(delimiterKeyword)) {
          // Delimiter keyword found - get the new delimiter (all consecutive letters).
          // But first push anything we found so far and haven't pushed yet.
          if (haveContent && tail > start) {
            result.push({
              delimiter,
              span: { start, length: tail - start },
              contentStart: head,
              state: StatementFinishState.NoDelimiter,
            });
            start = tail;
          }

          head = tail;
          tail += 10;
          let run = tail;

          // Skip leading spaces + tabs.
          while (run < end && (sql[run] === " " || sql[run] === "\t")) {
            ++run;
          }
          tail = run;

          // Forward to the first whitespace after the current position (on this line).
          while (
            run < end &&
            sql[run] !== "\n" &&
            sql[run] !== " " &&
            sql[run] !== "\t"
          ) {
            ++run;
          }

          delimiter = sql.substring(tail, run);
          const length = delimiter.length;
          if (length > 0) {
            tail += length - delimiter.length;

            result.push({
              delimiter,
              span: { start, length: run - start },
              contentStart: head,
              state: StatementFinishState.DelimiterChange,
            });

            tail = run;
            head = tail;
            start = head;
            haveContent = false;
          } else {
            haveContent = true;
            head = tail;
          }
        } else {
          ++tail;

          if (!haveContent) {
            haveContent = true;
            head = tail;
          }
        }

        break;
      }

      default:
        if (!haveContent && /\S/.test(sql[tail])) {
          haveContent = true;
          head = tail;
        }
        tail++;

        break;
    }
  }

  while (tail < end) {
    if (!checkDelimiter()) {
      handleStringsCommentsAndDelimiter();
    }
  }

  // Add remaining text to the range list.
  if (head < end) {
    result.push({
      span: { start, length: end - start },
      contentStart: haveContent ? head : start - 1, // -1 to indicate no content
      state: StatementFinishState.NoDelimiter,
    });
  } else if (head > start) {
    // Last statement consists solely of whitespaces and/or comments.
    // Which also means haveContent is false.
    result.push({
      span: { start, length: end - start },
      contentStart: start - 1,
      state: StatementFinishState.NoDelimiter,
    });
  }

  return result;
}
