package app;
import lombok.Getter;
import lombok.experimental.Accessors;
@Getter
@Accessors(prefix = "m")
public class Middle extends Base {
  private String mOther;
}
