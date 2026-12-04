"""Install the private playback API before starting the unmodified vendor main."""
import livecast_mock_server
from livecast_bridge import install


if __name__ == "__main__":
    install(livecast_mock_server)
    livecast_mock_server.main()
